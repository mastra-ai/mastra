import type { RouteResponse } from '@mastra/client-js';
import { DataList, useDataListKeyboard } from '@mastra/playground-ui/components/DataList';
import type { DataListSort } from '@mastra/playground-ui/components/DataList';
import { AgentIcon } from '@mastra/playground-ui/icons/AgentIcon';
import { WorkflowIcon } from '@mastra/playground-ui/icons/WorkflowIcon';
import { sortBy } from '@mastra/playground-ui/sort/sort-by';
import type { ListSort } from '@mastra/playground-ui/sort/sort-by';
import { useMemo } from 'react';
import { ScorerRow } from './scorer-row';
import type { ScorersListItem } from './scorer-row';

export type { ScorersListItem };

export type ScorersSortKey = 'name' | 'source' | 'agents' | 'workflows';
export type ScorersSort = ListSort<ScorersSortKey>;

const sortAccessors = {
  name: (scorer: ScorersListItem) => scorer.scorer.config?.name || scorer.id,
  source: (scorer: ScorersListItem) => scorer.source,
  agents: (scorer: ScorersListItem) => scorer.agentIds?.length ?? 0,
  workflows: (scorer: ScorersListItem) => scorer.workflowIds?.length ?? 0,
};

export interface ScorersListProps {
  scorers: RouteResponse<'GET /scores/scorers'>;
  isLoading: boolean;
  search?: string;
  sourceFilter?: string;
  sort?: ScorersSort;
  onSortChange?: (direction: DataListSort, key: ScorersSortKey) => void;
  /** When provided, rows become buttons that call this instead of navigating to the scorer page. */
  onSelectScorer?: (scorer: ScorersListItem) => void;
  /** Highlights the row for the given scorer id (used with `onSelectScorer`). */
  selectedScorerId?: string;
  /** Whether keyboard roving is bound globally. Defaults to `true`. */
  keyboardGlobal?: boolean;
}

const COLUMNS = 'minmax(0,1fr) minmax(0,1.5fr) auto auto auto';
const CENTERED = { align: 'center' } as const;
const LOADING_COLUMNS = [{}, {}, {}, CENTERED, CENTERED];

export function ScorersList({
  scorers,
  isLoading,
  search = '',
  sourceFilter = 'all',
  sort,
  onSortChange,
  onSelectScorer,
  selectedScorerId,
  keyboardGlobal = true,
}: ScorersListProps) {
  const scorerData = useMemo<ScorersListItem[]>(
    () =>
      Object.entries(scorers).map(([key, scorer]) => ({
        ...scorer,
        id: key,
      })),
    [scorers],
  );

  const filteredData = useMemo(() => {
    const term = search.toLowerCase();
    const filtered = scorerData.filter(s => {
      const matchesSearch =
        !term ||
        s.scorer.config?.id?.toLowerCase().includes(term) ||
        s.scorer.config?.name?.toLowerCase().includes(term);
      const matchesSource = sourceFilter === 'all' || s.source === sourceFilter;
      return matchesSearch && matchesSource;
    });
    return sortBy(filtered, sort, sortAccessors);
  }, [scorerData, search, sourceFilter, sort]);

  const { containerRef, getRowProps } = useDataListKeyboard({ count: filteredData.length, global: keyboardGlobal });

  const sortFor = (key: ScorersSortKey) => (sort?.key === key ? sort.direction : undefined);

  return (
    <DataList columns={COLUMNS} scrollRef={containerRef}>
      <DataList.Top>
        {onSortChange ? (
          <>
            <DataList.SortableTopCell sortKey="name" sort={sortFor('name')} onSortChange={onSortChange}>
              Name
            </DataList.SortableTopCell>
            <DataList.TopCell>Description</DataList.TopCell>
            <DataList.SortableTopCell sortKey="source" sort={sortFor('source')} onSortChange={onSortChange}>
              Source
            </DataList.SortableTopCell>
            <DataList.SortableTopCell
              sortKey="agents"
              sort={sortFor('agents')}
              onSortChange={onSortChange}
              align="center"
            >
              Agents
            </DataList.SortableTopCell>
            <DataList.SortableTopCell
              sortKey="workflows"
              sort={sortFor('workflows')}
              onSortChange={onSortChange}
              align="center"
            >
              Workflows
            </DataList.SortableTopCell>
          </>
        ) : (
          <>
            <DataList.TopCell>Name</DataList.TopCell>
            <DataList.TopCell>Description</DataList.TopCell>
            <DataList.TopCell>Source</DataList.TopCell>
            <DataList.TopCellSmart
              long="Agents"
              short={<AgentIcon />}
              tooltip="Number of attached agents"
              align="center"
            />
            <DataList.TopCellSmart
              long="Workflows"
              short={<WorkflowIcon />}
              tooltip="Number of attached workflows"
              align="center"
            />
          </>
        )}
      </DataList.Top>

      {isLoading ? (
        <DataList.LoadingRows label="Loading scorers" columns={LOADING_COLUMNS} />
      ) : (
        filteredData.map((scorer, index) => (
          <ScorerRow
            key={scorer.id}
            scorer={scorer}
            featured={selectedScorerId === scorer.id}
            onSelect={onSelectScorer}
            rowProps={getRowProps(index)}
          />
        ))
      )}
    </DataList>
  );
}

import { DataList, useDataListKeyboard } from '@mastra/playground-ui/components/DataList';
import type { DataListSort } from '@mastra/playground-ui/components/DataList';
import { IconCheckmark2Medium } from '@mastra/playground-ui/icons/central/IconCheckmark2Medium';
import { IconFileArrowRightIn } from '@mastra/playground-ui/icons/central/IconFileArrowRightIn';
import { IconFileArrowRightOut } from '@mastra/playground-ui/icons/central/IconFileArrowRightOut';
import { useLinkComponent } from '@mastra/playground-ui/lib/framework';
import { sortBy } from '@mastra/playground-ui/sort/sort-by';
import type { ListSort } from '@mastra/playground-ui/sort/sort-by';
import { truncateString } from '@mastra/playground-ui/utils/truncate-string';
import type { ProcessorInfo, ProcessorPhase } from '@mastra/react/hooks/processors';
import { useMemo } from 'react';

const phaseKeys: ProcessorPhase[] = ['input', 'inputStep', 'outputStep', 'outputStream', 'outputResult'];

export type ProcessorsSortKey = 'name' | 'agents';
export type ProcessorsSort = ListSort<ProcessorsSortKey>;

export interface ProcessorsListProps {
  processors: Record<string, ProcessorInfo>;
  isLoading: boolean;
  search?: string;
  sort?: ProcessorsSort;
  onSortChange?: (direction: DataListSort, key: ProcessorsSortKey) => void;
}

const sortAccessors = {
  name: (processor: ProcessorInfo) => processor.name || processor.id,
  agents: (processor: ProcessorInfo) => processor.agentIds?.length ?? 0,
};

const CENTERED = { align: 'center' } as const;
const LOADING_COLUMNS = [{}, {}, CENTERED, CENTERED, CENTERED, CENTERED, CENTERED, CENTERED];

export function ProcessorsList({ processors, isLoading, search = '', sort, onSortChange }: ProcessorsListProps) {
  const { paths, Link } = useLinkComponent();

  const processorData = useMemo(
    () => Object.values(processors ?? {}).filter(p => p.phases && p.phases.length > 0),
    [processors],
  );

  const filteredData = useMemo(() => {
    const term = search.toLowerCase();
    return sortBy(
      processorData.filter(p => p.id.toLowerCase().includes(term) || (p.name || '').toLowerCase().includes(term)),
      sort,
      sortAccessors,
    );
  }, [processorData, search, sort]);

  const { containerRef, getRowProps } = useDataListKeyboard({ count: filteredData.length, global: true });

  const sortFor = (key: ProcessorsSortKey) => (sort?.key === key ? sort.direction : undefined);

  return (
    <DataList columns="auto 1fr auto auto auto auto auto auto" scrollRef={containerRef}>
      <DataList.Top>
        {onSortChange ? (
          <DataList.SortableTopCell sortKey="name" sort={sortFor('name')} onSortChange={onSortChange}>
            Name
          </DataList.SortableTopCell>
        ) : (
          <DataList.TopCell>Name</DataList.TopCell>
        )}
        <DataList.TopCell>Description</DataList.TopCell>
        <DataList.TopCellSmart long="Input" short="Input" tooltip="Contains input phase" align="center" />
        <DataList.TopCellSmart
          long="Input Step"
          short={
            <>
              <IconFileArrowRightIn /> Step
            </>
          }
          tooltip="Contains input step phase"
          align="center"
        />
        <DataList.TopCellSmart
          long="Output Step"
          short={
            <>
              <IconFileArrowRightOut /> Step
            </>
          }
          tooltip="Contains output step phase"
          align="center"
        />
        <DataList.TopCellSmart
          long="Output Stream"
          short={
            <>
              <IconFileArrowRightOut /> Stream
            </>
          }
          tooltip="Contains output stream phase"
          align="center"
        />
        <DataList.TopCellSmart
          long="Output Result"
          short={
            <>
              <IconFileArrowRightOut /> Result
            </>
          }
          tooltip="Contains output result phase"
          align="center"
        />
        {onSortChange ? (
          <DataList.SortableTopCell
            sortKey="agents"
            sort={sortFor('agents')}
            onSortChange={onSortChange}
            align="center"
          >
            Used by
          </DataList.SortableTopCell>
        ) : (
          <DataList.TopCellSmart short="Used by" long="Used by Agents" align="center" />
        )}
      </DataList.Top>

      {!isLoading && filteredData.length === 0 && search ? (
        <DataList.NoMatch message="No Processors match your search" />
      ) : null}

      {isLoading ? (
        <DataList.LoadingRows label="Loading processors" columns={LOADING_COLUMNS} />
      ) : (
        filteredData.map((processor, index) => {
          const name = truncateString(processor.name || processor.id, 50);
          const description = truncateString(processor.description ?? '', 200);
          const agentsCount = processor.agentIds?.length ?? 0;
          const phaseSet = new Set(processor.phases || []);

          const linkTo = processor.isWorkflow
            ? paths.workflowLink(processor.id) + '/graph'
            : paths.processorLink(processor.id);

          return (
            <DataList.RowLink key={processor.id} to={linkTo} LinkComponent={Link} {...getRowProps(index)}>
              <DataList.NameCell>{name}</DataList.NameCell>
              <DataList.DescriptionCell>{description}</DataList.DescriptionCell>
              {phaseKeys.map(key => (
                <DataList.TextCell key={key} align="center">
                  {phaseSet.has(key) && <IconCheckmark2Medium className="mx-auto size-icon-md" />}
                </DataList.TextCell>
              ))}
              <DataList.TextCell align="center">{agentsCount || ''}</DataList.TextCell>
            </DataList.RowLink>
          );
        })
      )}
    </DataList>
  );
}

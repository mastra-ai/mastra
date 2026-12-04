import type { GetWorkflowResponse } from '@mastra/client-js';
import { useWorkflowsRunCounts } from '@mastra/react/hooks/workflows';
import { useMemo, useRef, useState } from 'react';
import type { SyntheticEvent } from 'react';
import { sortWorkflows } from './workflows-sort';
import type { WorkflowsSort, WorkflowsSortKey } from './workflows-sort';
import { flattenWorkflowTree } from '@/domains/workflows/utils/nested-workflows';
import type { WorkflowTreeRow } from '@/domains/workflows/utils/nested-workflows';
import { Badge } from '@/ds/components/Badge';
import type { DataListSort } from '@/ds/components/DataList';
import { DataList, useDataListKeyboard } from '@/ds/components/DataList';
import { DisclosureChevron } from '@/ds/components/DisclosureChevron';
import { LOADING_ROWS, SkeletonCell } from '@/ds/components/Skeleton';
import { statusDotClass } from '@/ds/components/StatusIndicators/status-dot-styles';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip';
import { Txt } from '@/ds/components/Txt';
import { IconPause } from '@/ds/icons/central/IconPause';
import { WorkflowIcon } from '@/ds/icons/WorkflowIcon';
import { focusRing } from '@/ds/primitives/transitions';
import { quietTextHover } from '@/ds/primitives/typography';
import { useLinkComponent } from '@/lib/framework';
import { filterBySearch } from '@/lib/search/search-score';
import { cn } from '@/utils/cn';
import { truncateString } from '@/utils/truncate-string';

export interface WorkflowsListProps {
  workflows: Record<string, GetWorkflowResponse>;
  isLoading: boolean;
  search?: string;
  sort?: WorkflowsSort;
  onSortChange?: (direction: DataListSort, key: WorkflowsSortKey) => void;
  requestContext?: Record<string, any>;
}

// Leading fixed expander column (outside the row link), then Name /
// Description / Running / Pending input / Steps. The Name column width is
// FIXED so tree indentation grows inside it (names truncate) — expanding
// nested levels can never widen columns and shift the table.
const GRID_COLUMNS = 'auto 24rem minmax(0, 1fr) auto auto auto';

/**
 * Tree connector for nested rows: one vertical guide per ancestor level that
 * has more siblings below, then a ├ stub (└ for the last child) linking the
 * row to its parent. Overshooting vertical margins let the lines span the
 * full row height; the cell's overflow clipping trims the excess.
 */
function TreeConnector({ guides, isLastChild }: { guides: boolean[]; isLastChild: boolean }) {
  return (
    <span aria-hidden className="-my-6 flex shrink-0 self-stretch">
      {guides.map((show, index) => (
        <span key={index} className={cn('w-6', show && 'border-l border-border')} />
      ))}
      <span className="relative w-6">
        <span className={cn('absolute top-0 left-0 border-l border-border', isLastChild ? 'h-1/2' : 'h-full')} />
        <span className="absolute top-1/2 left-0 w-3.5 border-b border-border" />
      </span>
    </span>
  );
}

/**
 * Fixed-width expander cell at the start of every row. Only the button lives
 * here — OUTSIDE the row link, so the toggle is never an interactive element
 * nested inside the anchor — while the tree lines stay in the Name cell. The
 * cell's content is identical in size on every row, so expanding a deep tree
 * never widens the column and shifts the table.
 */
function TreeToggleCell({
  row,
  isExpanded,
  onToggle,
}: {
  row: WorkflowTreeRow;
  isExpanded: boolean;
  onToggle: () => void;
}) {
  const hasToggle = row.kind === 'workflow' && row.nestedIds.length > 0;
  const workflowName = row.kind === 'workflow' ? row.workflow.name : row.stepId;

  return (
    <div className="flex items-center pl-5">
      {hasToggle ? (
        <button
          type="button"
          aria-expanded={isExpanded}
          aria-label={`${isExpanded ? 'Collapse' : 'Expand'} nested workflows of ${workflowName}`}
          className={cn(
            quietTextHover,
            "relative grid size-5 shrink-0 place-items-center before:absolute before:-inset-1.5 before:content-['']",
          )}
          onClick={event => {
            event.stopPropagation();
            onToggle();
          }}
        >
          <DisclosureChevron direction="right" className="size-4" />
        </button>
      ) : (
        <span className="size-5 shrink-0" aria-hidden />
      )}
    </div>
  );
}

const stopPropagation = (event: SyntheticEvent) => event.stopPropagation();

// Running, Pending input and Steps hold short numbers: their bars stay narrower than the headers, so the auto tracks
// keep the width the headers give them and don't move when the rows land.
const NUMBER_BAR = 'w-6';

/**
 * The list's rows while the workflows load, laid out like the loaded rows: the expander gutter stays empty, so the
 * columns sit where they will once the rows land.
 */
function WorkflowsListLoadingRows() {
  return (
    <div role="status" aria-label="Loading workflows" className="contents">
      {Array.from({ length: LOADING_ROWS }, (_, row) => (
        <DataList.RowStatic key={row} aria-hidden className="gap-0 px-0">
          <div className="flex items-center pl-5">
            <span className="size-5 shrink-0" />
          </div>
          <div className="col-span-5 col-start-2 grid grid-cols-subgrid gap-4 px-3">
            <DataList.Cell>
              <SkeletonCell row={row} column={0} />
            </DataList.Cell>
            <DataList.Cell>
              <SkeletonCell row={row} column={1} />
            </DataList.Cell>
            {[2, 3, 4].map(column => (
              <DataList.Cell key={column}>
                <SkeletonCell row={row} column={column} className={NUMBER_BAR} />
              </DataList.Cell>
            ))}
          </div>
        </DataList.RowStatic>
      ))}
    </div>
  );
}

/** Sortable header when the parent owns sort state; plain header otherwise. */
function SortHeader({
  sortKey,
  sort,
  onSortChange,
  children,
}: Pick<WorkflowsListProps, 'sort' | 'onSortChange'> & { sortKey: WorkflowsSortKey; children: string }) {
  if (!onSortChange) return <DataList.TopCell>{children}</DataList.TopCell>;
  return (
    <DataList.SortableTopCell
      sortKey={sortKey}
      sort={sort?.key === sortKey ? sort.direction : undefined}
      onSortChange={direction => onSortChange(direction, sortKey)}
    >
      {children}
    </DataList.SortableTopCell>
  );
}

/**
 * Wrapper owns focus/roving and activation so the expander gutter also
 * navigates; the link and the toggle stop propagation to avoid double
 * activation.
 */
function WorkflowRow({
  row,
  isExpanded,
  onToggle,
  runCount,
  rowProps,
}: {
  row: Extract<WorkflowTreeRow, { kind: 'workflow' }>;
  isExpanded: boolean;
  onToggle: () => void;
  runCount: { running?: number; suspended?: number } | undefined;
  rowProps: ReturnType<ReturnType<typeof useDataListKeyboard>['getRowProps']>;
}) {
  const { paths, Link } = useLinkComponent();
  const linkRef = useRef<HTMLAnchorElement>(null);
  const { workflow: wf, nestedIds } = row;
  const name = truncateString(wf.name, 50);
  const description = truncateString(wf.description ?? '', 200);
  const stepsCount = Object.keys(wf.steps ?? {}).length;
  const runningCount = runCount?.running ?? 0;
  const suspendedCount = runCount?.suspended ?? 0;
  const hasNested = nestedIds.length > 0;

  return (
    <DataList.RowWrapper {...rowProps} onSelectRow={() => linkRef.current?.click()}>
      <TreeToggleCell row={row} isExpanded={isExpanded} onToggle={onToggle} />
      <DataList.RowLink
        ref={linkRef}
        colStart={2}
        to={paths.workflowLink(wf.id)}
        LinkComponent={Link}
        tabIndex={-1}
        onClick={stopPropagation}
      >
        <DataList.NameCell>
          <span className="flex items-center gap-1.5">
            {row.depth > 0 ? <TreeConnector guides={row.guides} isLastChild={row.isLastChild} /> : null}
            <span className="truncate">{name}</span>
            {wf.origin === 'dynamic' ? (
              <Badge size="xs" variant="blue" title="Registered via the dynamic-workflows API">
                Dynamic
              </Badge>
            ) : null}
            {hasNested ? (
              <Txt
                as="span"
                variant="body-sm"
                tone="muted"
                title={`Nested workflows: ${nestedIds.join(', ')}`}
                className="inline-flex shrink-0 items-center gap-1"
              >
                <WorkflowIcon aria-hidden className="size-icon-sm" />
                {nestedIds.length}
              </Txt>
            ) : null}
          </span>
        </DataList.NameCell>
        <DataList.DescriptionCell>{description}</DataList.DescriptionCell>
        <DataList.TextCell className="text-center">
          {runningCount > 0 ? (
            <span
              className="inline-flex items-center gap-1.5 text-info-indicator"
              aria-label={`${runningCount} run${runningCount === 1 ? '' : 's'} in progress`}
            >
              <span aria-hidden className={statusDotClass({ tone: 'progress' })} />
              {runningCount}
            </span>
          ) : (
            ''
          )}
        </DataList.TextCell>
        <DataList.TextCell className="text-center">
          {suspendedCount > 0 ? (
            <span
              className="inline-flex items-center gap-1.5 text-warning-foreground"
              aria-label={`${suspendedCount} run${suspendedCount === 1 ? '' : 's'} awaiting input`}
            >
              <IconPause aria-hidden className="size-icon-sm" />
              {suspendedCount}
            </span>
          ) : (
            ''
          )}
        </DataList.TextCell>
        <DataList.TextCell className="text-center">{stepsCount || ''}</DataList.TextCell>
      </DataList.RowLink>
    </DataList.RowWrapper>
  );
}

export function WorkflowsList({
  workflows,
  isLoading,
  search = '',
  sort,
  onSortChange,
  requestContext,
}: WorkflowsListProps) {
  const [expandedPaths, setExpandedPaths] = useState<ReadonlySet<string>>(new Set());
  const runCounts = useWorkflowsRunCounts({ requestContext });

  const workflowData = useMemo(
    () =>
      Object.entries(workflows).map(([key, workflow]) => ({
        ...workflow,
        id: key,
      })),
    [workflows],
  );

  const filteredData = useMemo(
    () =>
      filterBySearch(
        workflowData,
        search,
        wf => wf.name ?? wf.id,
        wf => (wf.description ? [wf.description] : []),
      ),
    [workflowData, search],
  );

  // Sort applies to root workflows only; nested rows keep their tree order.
  const sortedData = useMemo(() => sortWorkflows(filteredData, sort, runCounts), [filteredData, sort, runCounts]);

  const rows = useMemo(
    () => flattenWorkflowTree(sortedData, workflows, expandedPaths),
    [sortedData, workflows, expandedPaths],
  );

  // Unregistered rows are non-interactive; keyboard navigation only visits workflow rows.
  const interactiveIndexByPathKey = useMemo(() => {
    const map = new Map<string, number>();
    for (const row of rows) {
      if (row.kind === 'workflow') map.set(row.pathKey, map.size);
    }
    return map;
  }, [rows]);

  const { containerRef, getRowProps } = useDataListKeyboard({ count: interactiveIndexByPathKey.size, global: true });

  const toggleExpanded = (pathKey: string) => {
    setExpandedPaths(previous => {
      const next = new Set(previous);
      if (next.has(pathKey)) {
        next.delete(pathKey);
      } else {
        next.add(pathKey);
      }
      return next;
    });
  };

  return (
    <DataList columns={GRID_COLUMNS} fit="container" scrollRef={containerRef}>
      <DataList.Top>
        <DataList.TopCell>
          <span className="sr-only">Expand</span>
        </DataList.TopCell>
        <SortHeader sortKey="name" sort={sort} onSortChange={onSortChange}>
          Name
        </SortHeader>
        <DataList.TopCell>Description</DataList.TopCell>
        <SortHeader sortKey="running" sort={sort} onSortChange={onSortChange}>
          Running
        </SortHeader>
        <SortHeader sortKey="suspended" sort={sort} onSortChange={onSortChange}>
          Pending input
        </SortHeader>
        <SortHeader sortKey="steps" sort={sort} onSortChange={onSortChange}>
          Number of steps
        </SortHeader>
      </DataList.Top>

      {isLoading ? (
        <WorkflowsListLoadingRows />
      ) : (
        <>
          {rows.length === 0 && search ? <DataList.NoMatch message="No Workflows match your search" /> : null}

          {rows.map(row => {
            const isExpanded = expandedPaths.has(row.pathKey);
            const toggle = () => toggleExpanded(row.pathKey);

            if (row.kind === 'unregistered') {
              // Mirrors WorkflowRow's RowWrapper + RowLink layout, minus hover and press states.
              return (
                <DataList.RowStatic key={`workflow-${row.pathKey}`} className="gap-0 px-0">
                  <TreeToggleCell row={row} isExpanded={isExpanded} onToggle={toggle} />
                  <div className="col-span-5 col-start-2 grid grid-cols-subgrid gap-4 px-3">
                    <DataList.NameCell>
                      <span className="flex items-center gap-1.5">
                        <TreeConnector guides={row.guides} isLastChild={row.isLastChild} />
                        <span className="truncate">{truncateString(row.stepId, 50)}</span>
                        <Tooltip>
                          <TooltipTrigger
                            render={<Txt as="span" variant="body-sm" tone="muted" />}
                            role="note"
                            tabIndex={0}
                            className={cn('shrink-0 rounded-sm', focusRing)}
                          >
                            not registered
                          </TooltipTrigger>
                          <TooltipContent className="max-w-72">
                            Runs as a step of its parent workflow. Add it to the workflows of your Mastra instance to
                            open, run, and inspect it on its own page.
                          </TooltipContent>
                        </Tooltip>
                      </span>
                    </DataList.NameCell>
                    <DataList.DescriptionCell>{truncateString(row.description ?? '', 200)}</DataList.DescriptionCell>
                    <DataList.TextCell className="text-center">{''}</DataList.TextCell>
                    <DataList.TextCell className="text-center">{''}</DataList.TextCell>
                    <DataList.TextCell className="text-center">{''}</DataList.TextCell>
                  </div>
                </DataList.RowStatic>
              );
            }

            return (
              <WorkflowRow
                key={`workflow-${row.pathKey}`}
                row={row}
                isExpanded={isExpanded}
                onToggle={toggle}
                runCount={runCounts[row.workflow.id]}
                rowProps={getRowProps(interactiveIndexByPathKey.get(row.pathKey) ?? -1)}
              />
            );
          })}
        </>
      )}
    </DataList>
  );
}

import { useRef } from 'react';
import type { SyntheticEvent } from 'react';
import { useWorkflowsList } from './workflows-list-context';
import { WorkflowsListTreeConnector } from './workflows-list-tree-connector';
import { WorkflowsListTreeToggleCell } from './workflows-list-tree-toggle-cell';
import type { WorkflowTreeRow } from '@/domains/workflows/utils/nested-workflows';
import { Badge } from '@/ds/components/Badge';
import { DataList } from '@/ds/components/DataList';
import { Txt } from '@/ds/components/Txt';
import { IconPause } from '@/ds/icons/central/IconPause';
import { WorkflowIcon } from '@/ds/icons/WorkflowIcon';
import { useLinkComponent } from '@/lib/framework';
import { truncateString } from '@/utils/truncate-string';

const stopPropagation = (event: SyntheticEvent) => event.stopPropagation();

const runsLabel = (count: number, state: string) => `${count} run${count === 1 ? '' : 's'} ${state}`;

/**
 * A registered workflow's row, linking to its page. The wrapper owns focus, roving and activation so the expander
 * gutter also navigates; the link and the toggle stop propagation to avoid a double activation.
 */
export function WorkflowsListWorkflowRow({ row }: { row: Extract<WorkflowTreeRow, { kind: 'workflow' }> }) {
  const { runCounts, rowPropsFor } = useWorkflowsList();
  const { paths, Link } = useLinkComponent();
  const linkRef = useRef<HTMLAnchorElement>(null);
  const { workflow, nestedIds } = row;
  const stepsCount = Object.keys(workflow.steps ?? {}).length;
  const runningCount = runCounts[workflow.id]?.running ?? 0;
  const suspendedCount = runCounts[workflow.id]?.suspended ?? 0;

  return (
    <DataList.RowWrapper {...rowPropsFor(row.pathKey)} onSelectRow={() => linkRef.current?.click()}>
      <WorkflowsListTreeToggleCell row={row} />
      <DataList.RowLink
        ref={linkRef}
        colStart={2}
        to={paths.workflowLink(workflow.id)}
        LinkComponent={Link}
        tabIndex={-1}
        onClick={stopPropagation}
      >
        <DataList.NameCell>
          <span className="flex items-center gap-1.5">
            {row.depth > 0 ? <WorkflowsListTreeConnector guides={row.guides} isLastChild={row.isLastChild} /> : null}
            <span className="truncate">{truncateString(workflow.name, 50)}</span>
            {workflow.origin === 'dynamic' ? (
              <Badge size="xs" variant="blue" title="Registered via the dynamic-workflows API">
                Dynamic
              </Badge>
            ) : null}
            {nestedIds.length > 0 ? (
              <Txt
                as="span"
                variant="body-sm"
                tone="muted"
                title={`Nested workflows: ${nestedIds.join(', ')}`}
                className="shrink-0"
              >
                <span className="inline-flex items-center gap-1.5">
                  <WorkflowIcon aria-hidden className="size-icon-sm" />
                  {nestedIds.length}
                </span>
              </Txt>
            ) : null}
          </span>
        </DataList.NameCell>
        <DataList.DescriptionCell>{truncateString(workflow.description ?? '', 200)}</DataList.DescriptionCell>
        <DataList.TextCell align="center">
          {runningCount > 0 ? (
            <span
              className="inline-flex items-center gap-1.5 text-info-indicator"
              aria-label={runsLabel(runningCount, 'in progress')}
            >
              <span aria-hidden className="size-2 rounded-full bg-info-indicator motion-safe:animate-pulse" />
              {runningCount}
            </span>
          ) : (
            ''
          )}
        </DataList.TextCell>
        <DataList.TextCell align="center">
          {suspendedCount > 0 ? (
            <span
              className="inline-flex items-center gap-1.5 text-warning-foreground"
              aria-label={runsLabel(suspendedCount, 'awaiting input')}
            >
              <IconPause aria-hidden className="size-icon-sm" />
              {suspendedCount}
            </span>
          ) : (
            ''
          )}
        </DataList.TextCell>
        <DataList.TextCell align="center">{stepsCount || ''}</DataList.TextCell>
      </DataList.RowLink>
    </DataList.RowWrapper>
  );
}

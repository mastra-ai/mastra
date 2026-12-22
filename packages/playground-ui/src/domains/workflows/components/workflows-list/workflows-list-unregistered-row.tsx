import { WorkflowsListTreeConnector } from './workflows-list-tree-connector';
import { WorkflowsListTreeToggleCell } from './workflows-list-tree-toggle-cell';
import type { WorkflowTreeRow } from '@/domains/workflows/utils/nested-workflows';
import { DataList } from '@/ds/components/DataList';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip';
import { Txt } from '@/ds/components/Txt';
import { truncateString } from '@/utils/truncate-string';

/**
 * A nested workflow that is not registered on its own: it has no page to open, so its row links nowhere. It mirrors
 * a workflow row's layout, minus the hover and press states.
 */
export function WorkflowsListUnregisteredRow({ row }: { row: Extract<WorkflowTreeRow, { kind: 'unregistered' }> }) {
  return (
    <DataList.RowStatic hasLeadingCell>
      <WorkflowsListTreeToggleCell row={row} />
      <div className="col-span-5 col-start-2 grid grid-cols-subgrid gap-4 px-3">
        <DataList.NameCell>
          <span className="flex items-center gap-1.5">
            <WorkflowsListTreeConnector guides={row.guides} isLastChild={row.isLastChild} />
            <span className="truncate">{truncateString(row.stepId, 50)}</span>
            <Tooltip>
              <TooltipTrigger
                focusable
                render={<Txt as="span" variant="body-sm" tone="muted" />}
                role="note"
                className="shrink-0"
              >
                not registered
              </TooltipTrigger>
              <TooltipContent className="max-w-72">
                Runs as a step of its parent workflow. Add it to the workflows of your Mastra instance to open, run, and
                inspect it on its own page.
              </TooltipContent>
            </Tooltip>
          </span>
        </DataList.NameCell>
        <DataList.DescriptionCell>{truncateString(row.description ?? '', 200)}</DataList.DescriptionCell>
        <DataList.TextCell align="center">{''}</DataList.TextCell>
        <DataList.TextCell align="center">{''}</DataList.TextCell>
        <DataList.TextCell align="center">{''}</DataList.TextCell>
      </div>
    </DataList.RowStatic>
  );
}

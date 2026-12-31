import type { ListWorkflowRunsResponse } from '@mastra/client-js';
import { useState } from 'react';
import type { ReactNode } from 'react';

import { WorkflowRunStatusIcon } from '../components/workflow-run-status-icon';
import { getRunResourceId, getRunTimestamp } from '../utils';
import { DeleteWorkflowRunDialog } from './delete-workflow-run-dialog';
import { parseRunSnapshot } from './parse-run-snapshot';
import { WorkflowRecentRunMeta } from './workflow-recent-run-meta';

import { ThreadListItem } from '@/ds/components/ThreadList';
import { Txt } from '@/ds/components/Txt';
import { useLinkComponent } from '@/lib/framework';

export interface WorkflowRecentRunProps {
  workflowId: string;
  run: ListWorkflowRunsResponse['runs'][number];
  /** The run open on the page. */
  isActive?: boolean;
  /** Deletes the run once the user confirms it. Left out, the row offers no delete. */
  onDelete?: () => void;
  /** Shown under the run's id, e.g. `WorkflowRecentRuns.RunInput` for the open run. */
  children?: ReactNode;
}

/** One run: its status, id, start time and resource, linking to the run. */
export function WorkflowRecentRun({ workflowId, run, isActive = false, onDelete, children }: WorkflowRecentRunProps) {
  const { Link, paths } = useLinkComponent();
  const [isConfirmingDelete, setIsConfirmingDelete] = useState(false);
  const snapshot = parseRunSnapshot(run.snapshot);

  const confirmDelete = () => {
    setIsConfirmingDelete(false);
    onDelete?.();
  };

  return (
    <>
      <ThreadListItem
        as={Link}
        to={paths.workflowRunLink(workflowId, run.runId)}
        isActive={isActive}
        onDelete={onDelete ? () => setIsConfirmingDelete(true) : undefined}
        deleteLabel="delete run"
        multiline
      >
        <span className="flex w-full min-w-0 items-center gap-2 px-1 text-left">
          {snapshot && (
            <span className="shrink-0">
              <WorkflowRunStatusIcon status={snapshot.status} />
            </span>
          )}
          <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
            <span className="flex w-full min-w-0 items-center gap-2">
              <Txt as="span" variant="column" tone="ink" truncate className="min-w-0 flex-1" title={run.runId}>
                {run.runId}
              </Txt>
            </span>
            <WorkflowRecentRunMeta
              timestamp={getRunTimestamp(snapshot?.timestamp)}
              resourceId={getRunResourceId(run)}
            />
            {children}
          </span>
        </span>
      </ThreadListItem>
      {onDelete && (
        <DeleteWorkflowRunDialog
          open={isConfirmingDelete}
          onOpenChange={setIsConfirmingDelete}
          onConfirm={confirmDelete}
        />
      )}
    </>
  );
}

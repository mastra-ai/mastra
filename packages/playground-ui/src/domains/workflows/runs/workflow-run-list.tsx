import type { MastraClient } from '@mastra/client-js';
import { useDeleteWorkflowRun, useWorkflowRun, useWorkflowRuns } from '@mastra/react/hooks/workflows';
import { useState } from 'react';
import { z } from 'zod';
import { WorkflowRunStatusIcon } from '../components/workflow-run-status-icon';
import { getRunResourceId, getRunTimestamp } from '../utils';
import { AlertDialog } from '@/ds/components/AlertDialog';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ds/components/Collapsible';
import { DisclosureChevron } from '@/ds/components/DisclosureChevron';
import { Metadata } from '@/ds/components/Metadata';
import { ScrollArea } from '@/ds/components/ScrollArea';
import { Skeleton, SkeletonRows, SkeletonText } from '@/ds/components/Skeleton';
import { ThreadList, ThreadListEmpty, ThreadListItem, ThreadListItems } from '@/ds/components/ThreadList';
import { Txt } from '@/ds/components/Txt';
import { useLinkComponent } from '@/lib/framework';
import { formatDate } from '@/utils/date-format';
import { toast } from '@/utils/toast';

export interface WorkflowRecentRunsProps {
  workflowId: string;
  runId?: string;
  canDelete: boolean;
}

const runSnapshotSchema = z.object({
  status: z.enum(['running', 'failed', 'canceled', 'pending', 'waiting', 'paused', 'suspended', 'success']),
  timestamp: z.number().optional(),
});
const wrappedRunInputSchema = z.object({ output: z.unknown() });
type RunSnapshot = z.infer<typeof runSnapshotSchema>;
type WorkflowRuns = Awaited<ReturnType<ReturnType<MastraClient['getWorkflow']>['runs']>>;
type WorkflowRunSnapshot = WorkflowRuns['runs'][number]['snapshot'];

function parseRunSnapshot(snapshot: WorkflowRunSnapshot): RunSnapshot | undefined {
  const result = runSnapshotSchema.safeParse(snapshot);
  return result.success ? result.data : undefined;
}

function formatRunInput(input: unknown): string | null {
  if (input == null) return null;

  const parsedString = z.string().safeParse(input);
  if (parsedString.success) return parsedString.data;

  const parsedWrappedInput = wrappedRunInputSchema.safeParse(input);
  const inputValue = parsedWrappedInput.success ? parsedWrappedInput.data.output : input;

  try {
    return JSON.stringify(inputValue);
  } catch {
    return null;
  }
}

function WorkflowRunMeta({ timestamp, resourceId }: { timestamp?: number; resourceId?: string }) {
  if (timestamp === undefined && !resourceId) return null;

  return (
    <Txt as="span" variant="meta" tone="muted" className="block w-full min-w-0">
      <Metadata singleLine>
        {timestamp !== undefined && (
          <Metadata.Item className="shrink-0">
            <time dateTime={new Date(timestamp).toISOString()}>{formatDate(timestamp, 'date-time')}</time>
          </Metadata.Item>
        )}
        {resourceId && <Metadata.Item title={`Resource ${resourceId}`}>{resourceId}</Metadata.Item>}
      </Metadata>
    </Txt>
  );
}

export const WorkflowRecentRuns = ({ workflowId, runId, canDelete: canDeleteRun }: WorkflowRecentRunsProps) => {
  const [isOpen, setIsOpen] = useState(true);
  const [deleteRunId, setDeleteRunId] = useState<string | null>(null);

  const { Link, paths, navigate } = useLinkComponent();
  const {
    isLoading,
    error,
    data: runs,
    setEndOfListElement,
    isFetchingNextPage,
    hasNextPage,
  } = useWorkflowRuns({ workflowId: workflowId, summary: true });
  // The list only carries summary snapshots; the active run's input comes from the full run.
  const { data: activeRun } = useWorkflowRun({
    workflowId: workflowId,
    runId: runId ?? '',
    queryOptions: { enabled: Boolean(workflowId && runId) },
  });
  const activeRunInput = formatRunInput(activeRun?.payload);
  const { mutateAsync: deleteRun } = useDeleteWorkflowRun({ workflowId: workflowId });

  const handleDelete = async (runId: string) => {
    try {
      await deleteRun({ runId });
      toast.success('Workflow run deleted successfully');
      setDeleteRunId(null);
      navigate(paths.workflowLink(workflowId));
    } catch {
      toast.error('Failed to delete workflow run');
      setDeleteRunId(null);
    }
  };

  const runList = runs || [];

  return (
    <>
      <Collapsible open={isOpen} onOpenChange={setIsOpen} className="flex min-h-0 flex-col">
        <CollapsibleTrigger className="flex shrink-0 items-center gap-2 px-4 py-3 text-left text-caption text-muted-foreground">
          <DisclosureChevron direction="right" className="size-4 text-muted-foreground" />
          <span>Recent runs</span>
          {isLoading ? (
            <SkeletonText line="text-meta" className="h-2.5 w-4" />
          ) : !error ? (
            <Txt as="span" variant="meta" tone="muted">
              {runList.length}
              {hasNextPage ? '+' : ''}
            </Txt>
          ) : null}
        </CollapsibleTrigger>
        <CollapsibleContent keepMounted fill className="flex min-h-0 flex-col">
          <ScrollArea className="min-h-0 w-full flex-1" mask={{ top: false }}>
            {isLoading ? (
              // One row: about the height of the empty state, the most likely answer for a workflow's first visit.
              <SkeletonRows label="Loading runs" rows={1} className="gap-1 p-1">
                <RunRowSkeleton />
              </SkeletonRows>
            ) : (
              <ThreadList aria-label="Workflow runs" embedded>
                {runList.length === 0 ? (
                  <ThreadListEmpty>
                    {error
                      ? 'Unable to load workflow runs.'
                      : 'Your run history will appear here once you run the workflow'}
                  </ThreadListEmpty>
                ) : (
                  <ThreadListItems>
                    {runList.map(run => {
                      const isActiveRun = run.runId === runId;
                      const snapshot = parseRunSnapshot(run.snapshot);
                      const runInput = isActiveRun ? activeRunInput : null;

                      return (
                        <ThreadListItem
                          key={`run-${run.runId}`}
                          as={Link}
                          to={paths.workflowRunLink(workflowId, run.runId)}
                          isActive={isActiveRun}
                          onDelete={canDeleteRun ? () => setDeleteRunId(run.runId) : undefined}
                          deleteLabel="delete run"
                          className="h-auto min-h-0 items-stretch py-1"
                        >
                          <span className="flex w-full min-w-0 items-center gap-2.5 px-1 text-left">
                            {snapshot && (
                              <span className="shrink-0">
                                <WorkflowRunStatusIcon status={snapshot.status} />
                              </span>
                            )}
                            <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
                              <span className="flex w-full min-w-0 items-center gap-2">
                                <Txt
                                  as="span"
                                  variant="column"
                                  tone="ink"
                                  className="min-w-0 flex-1 truncate"
                                  title={run.runId}
                                >
                                  {run.runId}
                                </Txt>
                              </span>
                              <WorkflowRunMeta
                                timestamp={getRunTimestamp(snapshot?.timestamp)}
                                resourceId={getRunResourceId(run)}
                              />
                              {runInput && (
                                <Txt as="span" variant="caption" tone="muted" className="block w-full min-w-0 truncate">
                                  {runInput}
                                </Txt>
                              )}
                            </span>
                          </span>
                        </ThreadListItem>
                      );
                    })}

                    {isFetchingNextPage && (
                      <li>
                        <SkeletonRows label="Loading more runs" rows={2} className="gap-1">
                          <RunRowSkeleton />
                        </SkeletonRows>
                      </li>
                    )}
                    <li>
                      <div ref={setEndOfListElement} />
                    </li>
                  </ThreadListItems>
                )}
              </ThreadList>
            )}
          </ScrollArea>
        </CollapsibleContent>
      </Collapsible>

      <DeleteRunDialog
        open={!!deleteRunId}
        onOpenChange={() => setDeleteRunId(null)}
        onDelete={() => {
          if (deleteRunId) {
            void handleDelete(deleteRunId);
          }
        }}
      />
    </>
  );
};

interface DeleteRunDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDelete: () => void;
}
const DeleteRunDialog = ({ open, onOpenChange, onDelete }: DeleteRunDialogProps) => {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialog.Content>
        <AlertDialog.Header>
          <AlertDialog.Title>Are you absolutely sure?</AlertDialog.Title>
          <AlertDialog.Description>
            This action cannot be undone. This will permanently delete the workflow run and remove it from our servers.
          </AlertDialog.Description>
        </AlertDialog.Header>
        <AlertDialog.Footer>
          <AlertDialog.Cancel>Cancel</AlertDialog.Cancel>
          <AlertDialog.Action onClick={onDelete}>Continue</AlertDialog.Action>
        </AlertDialog.Footer>
      </AlertDialog.Content>
    </AlertDialog>
  );
};

/** One run row while runs load: the status icon and the two lines (run id, meta) of a loaded row. */
function RunRowSkeleton() {
  return (
    <div aria-hidden className="flex items-center gap-2.5 px-4 py-1">
      <Skeleton className="size-icon-sm shrink-0 rounded-full" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <SkeletonText line="text-column" className="h-3 w-4/5" />
        <SkeletonText line="text-meta" className="h-2.5 w-1/2" />
      </div>
    </div>
  );
}

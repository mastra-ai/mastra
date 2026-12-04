import type { WorkflowRunStatus } from '@mastra/core/workflows';
import { useState, useEffect, useContext, useRef } from 'react';
import type { ReactNode } from 'react';
import { z } from 'zod/v4';
import type { WorkflowRunContextType } from '../context/workflow-run-context';
import { WorkflowRunContext } from '../context/workflow-run-context';
import { getRunResourceId, isWorkflowRunFinished } from '../utils';
import { useSuspendedSteps, useWorkflowSchemas } from './use-workflow-trigger';
import { WorkflowCancelButton } from './workflow-cancel-button';
import { WorkflowDebugModeSwitch } from './workflow-debug-mode-switch';
import { WorkflowDebugStepControls } from './workflow-debug-step-controls';
import { WorkflowInputTypeToggle } from './workflow-input-type-toggle';
import { WorkflowRunData } from './workflow-run-data';
import { WorkflowRunError } from './workflow-run-error';
import { RunWorkflowHeader } from './workflow-run-header';
import { WorkflowTriggerForm } from './workflow-trigger-form';
import type { WorkflowTriggerFormProps } from './workflow-trigger-form';
import { InitialWorkflowHeader } from './workflow-trigger-header';
import { Button } from '@/ds/components/Button';
import { CopyButton } from '@/ds/components/CopyButton';
import { Skeleton, SkeletonText } from '@/ds/components/Skeleton';
import { statusDotClass } from '@/ds/components/StatusIndicators';
import { Txt } from '@/ds/components/Txt';
import { IconPlay } from '@/ds/icons/central/IconPlay';
import { Icon } from '@/ds/icons/Icon';
import { WorkflowIcon } from '@/ds/icons/WorkflowIcon';
import { useLocalStorageState } from '@/hooks/use-local-storage-state';
import { toast } from '@/utils/toast';

const noop = () => {};

export type WorkflowTriggerProps = Pick<
  WorkflowRunContextType,
  | 'workflowId'
  | 'workflow'
  | 'isLoading'
  | 'createWorkflowRun'
  | 'streamWorkflow'
  | 'resumeWorkflow'
  | 'isStreamingWorkflow'
  | 'isCancellingWorkflowRun'
  | 'cancelWorkflowRun'
> & {
  paramsRunId?: string;
  paramsRunStatus?: WorkflowRunStatus;
  observeWorkflowStream?: (params: { workflowId: string; runId: string }) => void;
  requestContext: Record<string, any>;
  runActionsSlot?: (ctx: WorkflowRunActionsContext) => ReactNode;
  canExecute: boolean;
};

export interface WorkflowRunActionsContext {
  resourceId: string;
  setResourceId: (resourceId: string) => void;
}

export function WorkflowTrigger({
  workflowId,
  paramsRunId,
  paramsRunStatus,
  workflow,
  isLoading,
  createWorkflowRun,
  streamWorkflow,
  observeWorkflowStream,
  isStreamingWorkflow,
  isCancellingWorkflowRun,
  cancelWorkflowRun,
  requestContext,
  runActionsSlot,
  canExecute: canExecuteWorkflow,
}: WorkflowTriggerProps) {
  const {
    result,
    setResult,
    payload,
    setPayload,
    setRunId: setContextRunId,
    runId: contextRunId,
    runSnapshot,
    workflowError,
  } = useContext(WorkflowRunContext);

  const [isStarting, setIsStarting] = useState(false);
  const pendingStart = useRef<AbortController | null>(null);
  const observedParamRun = useRef<string | null>(null);
  const [cancelResponse, setCancelResponse] = useState<{ runId: string; message: string }>();
  const [resourceId, setResourceId] = useLocalStorageState({
    initialKey: `workflow-run-resource-id:${workflowId}`,
    defaultValue: '',
    schema: z.string(),
  });

  const activeRunId = paramsRunId || contextRunId;
  const currentCancellation = cancelResponse?.runId === activeRunId ? cancelResponse : undefined;
  const streamResultToUse = activeRunId ? result : null;
  const suspendedSteps = useSuspendedSteps(streamResultToUse, activeRunId);
  const { zodSchemaToUse, hasStateSchema } = useWorkflowSchemas(workflow);

  const hasFinished = isWorkflowRunFinished(streamResultToUse?.status);

  const isPausedDebug = streamResultToUse?.status === 'paused';

  useEffect(() => () => pendingStart.current?.abort(), []);

  const handleExecuteWorkflow = async (data: Parameters<WorkflowTriggerFormProps['onExecute']>[0]) => {
    if (!workflow || isStarting) return;
    pendingStart.current?.abort();
    const request = new AbortController();
    pendingStart.current = request;
    setIsStarting(true);
    try {
      setCancelResponse(undefined);
      setResult(null);

      const trimmedResourceId = resourceId.trim() || undefined;
      const run = await createWorkflowRun({ workflowId, resourceId: trimmedResourceId });
      if (request.signal.aborted) return;

      setContextRunId(run.runId);
      setIsStarting(false);

      const { initialState, inputData: dataInputData } = data ?? {};
      const inputData = hasStateSchema ? dataInputData : data;

      await streamWorkflow({
        workflowId,
        runId: run.runId,
        inputData,
        initialState,
        requestContext,
        resourceId: trimmedResourceId,
      });
    } catch (error) {
      if (!request.signal.aborted) toast.error(error instanceof Error ? error.message : 'Error executing workflow');
    } finally {
      if (!request.signal.aborted) setIsStarting(false);
    }
  };

  const handleCancelWorkflowRun = async () => {
    if (!activeRunId) return;
    const resultWithoutStream = result?.status === 'paused' || result?.status === 'suspended' ? result : undefined;
    try {
      const response = await cancelWorkflowRun({ workflowId, runId: activeRunId });
      setCancelResponse({ ...response, runId: activeRunId });
      if (resultWithoutStream) setResult({ ...resultWithoutStream, status: 'canceled' });
    } catch {
      toast.error('Error cancelling workflow run');
    }
  };

  useEffect(() => {
    if (!paramsRunId || !observeWorkflowStream) return;
    // Observing twice releases the stream reader and resets the run back to its snapshot.
    const paramRun = `${workflowId}:${paramsRunId}`;
    if (observedParamRun.current === paramRun) return;
    observedParamRun.current = paramRun;
    observeWorkflowStream({ workflowId, runId: paramsRunId });
  }, [paramsRunId, observeWorkflowStream, workflowId]);

  if (isLoading) return <WorkflowTriggerSkeleton withDebugSwitch={!paramsRunId} />;

  if (!workflow) return null;

  const isSuspendedSteps = suspendedSteps.length > 0;
  const showsCancelButton = streamResultToUse?.status === 'running' || streamResultToUse?.status === 'suspended';

  const isViewingRun = !!activeRunId;
  const runStatus = streamResultToUse?.status ?? paramsRunStatus ?? (isStreamingWorkflow ? 'running' : 'pending');
  const cancelAction = (
    <WorkflowCancelButton
      status={streamResultToUse?.status}
      cancelMessage={currentCancellation?.message ?? null}
      isCancelling={isCancellingWorkflowRun}
      onCancel={handleCancelWorkflowRun}
      disabled={!canExecuteWorkflow}
    />
  );
  const headingSlot = isViewingRun ? (
    <RunWorkflowHeader
      runId={activeRunId}
      status={runStatus}
      result={streamResultToUse}
      timestamp={runSnapshot?.timestamp}
      resourceId={getRunResourceId(runSnapshot)}
    />
  ) : (
    <InitialWorkflowHeader workflow={workflow} workflowId={workflowId} />
  );

  return (
    <div className="pt-3">
      <div>
        {isSuspendedSteps && isStreamingWorkflow && (
          <div className="-mt-5 flex items-center gap-2 border-b border-border bg-card px-5 py-2">
            <Icon>
              <span className={statusDotClass({ tone: 'progress' })} />
            </Icon>
            <Txt>Resuming workflow</Txt>
          </div>
        )}

        {canExecuteWorkflow && (
          <WorkflowTriggerForm
            key={`${workflowId}:${activeRunId || 'new'}`}
            zodSchema={zodSchemaToUse}
            defaultValues={payload}
            isStreaming={isStarting || isStreamingWorkflow}
            onExecute={data => {
              setPayload(data);
              void handleExecuteWorkflow(data);
            }}
            isViewingRun={isViewingRun}
            isProcessorWorkflow={workflow?.isProcessorWorkflow}
            collapsible={false}
            headingSlot={headingSlot}
            leftActions={!paramsRunId ? <WorkflowDebugModeSwitch /> : undefined}
            submitButtonLabel={isStarting ? 'Starting…' : 'Run'}
            submitActions={runActionsSlot?.({ resourceId, setResourceId })}
          />
        )}

        {!canExecuteWorkflow && (
          <Txt variant="caption" tone="muted" className="px-5 py-2">
            You don't have permission to execute workflows.
          </Txt>
        )}

        {hasFinished && streamResultToUse && (
          <WorkflowRunError result={streamResultToUse} workflowError={workflowError} className="mx-5 mb-4" />
        )}

        {isPausedDebug && canExecuteWorkflow && (
          <div className="px-5 pt-3 pb-4">
            <WorkflowDebugStepControls
              requestContext={requestContext}
              isStreaming={isStreamingWorkflow}
              disabled={isCancellingWorkflowRun || !!currentCancellation}
            >
              {cancelAction}
            </WorkflowDebugStepControls>
          </div>
        )}

        {showsCancelButton && (
          <div data-testid="workflow-cancel-action" className="flex justify-end px-5 pt-3 pb-4">
            {cancelAction}
          </div>
        )}
        {streamResultToUse && <WorkflowRunData key={activeRunId} input={payload} result={streamResultToUse} />}
      </div>
    </div>
  );
}

/**
 * The run form while the workflow definition loads: its heading (icon, name, step count), the input type row, one
 * field and the submit row, at their loaded sizes, so the panel neither grows nor shrinks once it lands.
 */
function WorkflowTriggerSkeleton({ withDebugSwitch }: { withDebugSwitch: boolean }) {
  return (
    <div role="status" aria-label="Loading workflow" className="pt-3">
      <div aria-hidden inert className="flex items-center gap-2 border-b border-border px-5 pb-3">
        <Icon className="shrink-0 text-muted-foreground">
          <WorkflowIcon />
        </Icon>
        <SkeletonText line="text-subheading" className="w-32" />
        <CopyButton content="" variant="ghost" className="shrink-0" />
        <Skeleton className="ml-auto h-5 w-14 rounded-md" />
      </div>
      <div inert className="flex justify-between gap-3 px-5 py-3">
        <Txt as="p" variant="caption" tone="muted">
          Next run input
        </Txt>
        <div className="shrink-0">
          <WorkflowInputTypeToggle value="form" onChange={noop} disabled compact />
        </div>
      </div>
      <div inert className="flex flex-col gap-2 px-5 pb-4">
        <SkeletonText className="w-20" />
        <Skeleton className="h-control-md w-full rounded-lg" />
        <div className="mt-6 flex items-center justify-between gap-1 border-t border-border pt-3">
          {withDebugSwitch ? <WorkflowDebugModeSwitch /> : <div />}
          <Button variant="primary" icon={<IconPlay />} disabled>
            Run
          </Button>
        </div>
      </div>
    </div>
  );
}

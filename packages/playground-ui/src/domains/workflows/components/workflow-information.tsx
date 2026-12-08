import { WorkflowInformationLayout } from './workflow-information-layout';
import { WorkflowInformationNewRunButton } from './workflow-information-new-run-button';
import { WorkflowInformationRunPanel } from './workflow-information-run-panel';

/**
 * The side panel beside a workflow's graph. The root lays out the run over its recent runs; the host owns the
 * workflow, the run state and the history, and composes:
 *
 * ```tsx
 * <WorkflowInformation
 *   runPanel={
 *     <WorkflowInformation.RunPanel
 *       status={result?.status}
 *       actions={runId && <WorkflowInformation.NewRunButton workflowId={workflowId} onClick={reset} />}
 *     >
 *       <WorkflowTrigger … />
 *     </WorkflowInformation.RunPanel>
 *   }
 *   recentRuns={<WorkflowRecentRuns>…</WorkflowRecentRuns>}
 * />
 * ```
 */
export const WorkflowInformation = Object.assign(WorkflowInformationLayout, {
  RunPanel: WorkflowInformationRunPanel,
  NewRunButton: WorkflowInformationNewRunButton,
});

export { useWorkflowInformationRunPanel } from './workflow-information-run-panel-context';
export type { WorkflowInformationProps } from './workflow-information-layout';
export type { WorkflowInformationRunPanelProps } from './workflow-information-run-panel';
export type { WorkflowInformationNewRunButtonProps } from './workflow-information-new-run-button';

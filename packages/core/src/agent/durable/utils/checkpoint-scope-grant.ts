import type { WorkflowsStorage } from '../../../storage';
import type { WorkflowRunState } from '../../../workflows/types';
import { intersectDurableRunScopeGrants } from '../../scopes';
import type { DurableRunScopeGrant } from '../../scopes';
import { DurableStepIds } from '../constants';

/**
 * The scopes a parked durable run still holds: its starting grant narrowed by every checkpoint it saved. Another
 * engine, such as Inngest, names its iteration workflow and the iteration's run.
 */
export async function loadCheckpointScopeGrant(
  workflowsStore: WorkflowsStorage | undefined,
  parent: WorkflowRunState | undefined,
  {
    iterationWorkflowName = DurableStepIds.AGENTIC_EXECUTION,
    nestedRunId,
  }: { iterationWorkflowName?: string; nestedRunId?: string } = {},
): Promise<DurableRunScopeGrant> {
  if (!parent) return intersectDurableRunScopeGrants(undefined);
  const ceiling = parent.context?.input?.state?.scopeGrant;
  const iteration = parent.context?.[iterationWorkflowName];
  if (!iteration) {
    // Before the first iteration, only the committed initializer can seed scopes.
    const initialized = parent.context?.['init-iteration-state'];
    return intersectDurableRunScopeGrants(
      ceiling,
      initialized?.status === 'success' ? initialized.output?.state?.scopeGrant : undefined,
    );
  }
  try {
    const run = await workflowsStore?.getWorkflowRunById({
      runId: nestedRunId ?? iteration.metadata?.nestedRunId ?? parent.runId,
      workflowName: iterationWorkflowName,
    });
    const snapshot: WorkflowRunState | undefined =
      typeof run?.snapshot === 'string' ? JSON.parse(run.snapshot) : run?.snapshot;
    const checkpoints = [snapshot?.context?.input?.state?.scopeGrant];
    const llm = snapshot?.context?.[DurableStepIds.LLM_EXECUTION];
    if (llm?.status === 'success') checkpoints.push(llm.output?.state?.scopeGrant);
    const tool = snapshot?.context?.[DurableStepIds.TOOL_CALL];
    if (tool?.status === 'suspended') {
      const perCall =
        tool.suspendPayload?.__workflow_meta?.foreachOutput ?? ('output' in tool ? tool.output : undefined);
      if (Array.isArray(perCall)) {
        if (!perCall.some(call => call?.status === 'suspended')) checkpoints.push(undefined);
        for (const call of perCall) {
          if (call?.status === 'suspended') checkpoints.push(call.suspendPayload?.scopeGrant);
          if (call?.status === 'success') checkpoints.push(call.output?.scopeGrant);
        }
      } else {
        checkpoints.push(tool.suspendPayload?.scopeGrant);
      }
    } else if (tool?.status === 'success') {
      const results = tool.output;
      if (Array.isArray(results)) checkpoints.push(...results.map(result => result?.scopeGrant));
      else checkpoints.push(undefined);
    }
    return intersectDurableRunScopeGrants(ceiling, ...checkpoints);
  } catch {
    return intersectDurableRunScopeGrants(undefined);
  }
}

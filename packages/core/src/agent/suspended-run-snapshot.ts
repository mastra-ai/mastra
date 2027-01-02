import { AGENTIC_LOOP_WORKFLOW_ID } from '../loop/loop-builder';
import { findLatestSuspendedAutoResume } from '../loop/suspended-run-auto-resume';
import type { WorkflowRunState } from '../workflows/types';
import type { Agent, AgentRunToolCall } from './agent';
import { DurableStepIds } from './durable/constants';
import { readPersistedRunScopes } from './scopes';

// Readers for what a suspended run persisted in its workflow snapshot. They read
// both the plain agentic-loop snapshot and the durable one, since
// `listSuspendedRuns()` lists runs from both.

export function getSnapshotAgentId(existingSnapshot: WorkflowRunState | null | undefined): string | undefined {
  for (const key in existingSnapshot?.context) {
    const step = existingSnapshot?.context[key];
    if (step && step.status === 'suspended' && step.suspendPayload?.__agentId) {
      return step.suspendPayload.__agentId;
    }
  }

  // Durable agentic-loop snapshots persist the owning agent id on the
  // serialized workflow input instead of in suspend payloads.
  const durableAgentId = (existingSnapshot?.context as Record<string, any> | undefined)?.input?.agentId;
  if (typeof durableAgentId === 'string') {
    return durableAgentId;
  }

  return undefined;
}

/**
 * Exact stored version id the run was executing when it suspended, if any. Absent for
 * code-defined agents and for snapshots written before version pinning existed.
 */
export function getSnapshotAgentVersionId(existingSnapshot: WorkflowRunState | null | undefined): string | undefined {
  for (const key in existingSnapshot?.context) {
    const step = existingSnapshot?.context[key];
    if (step && step.status === 'suspended' && step.suspendPayload?.__agentVersionId) {
      return step.suspendPayload.__agentVersionId;
    }
  }

  return undefined;
}

/** Whether a parked run resumes with the thread's next message (`autoResumeSuspendedTools`). */
export async function resumesWithNextMessage(agent: Agent<any, any, any, any>, runId: string): Promise<boolean> {
  const workflowsStore = await agent.getMastraInstance?.()?.getStorage?.()?.getStore('workflows');
  const snapshot =
    (await workflowsStore?.loadWorkflowSnapshot({ workflowName: DurableStepIds.AGENTIC_LOOP, runId })) ??
    (await workflowsStore?.loadWorkflowSnapshot({ workflowName: AGENTIC_LOOP_WORKFLOW_ID, runId }));
  const input = (snapshot?.context as Record<string, any> | undefined)?.input;

  const autoResume = findLatestSuspendedAutoResume(snapshot) ?? input?.options?.autoResumeSuspendedTools;
  if (!autoResume) return false;

  const needsApproval = getSuspendedToolCalls(snapshot).some(call => call.requiresApproval);
  return !needsApproval;
}

export function getSuspendedToolCalls(existingSnapshot: WorkflowRunState | null | undefined): AgentRunToolCall[] {
  const toolCalls: AgentRunToolCall[] = [];

  const collectFromPayload = (payload: Record<string, any>, stepKey: string) => {
    if (payload.requireToolApproval) {
      toolCalls.push({
        toolCallId: payload.requireToolApproval.toolCallId,
        toolName: payload.requireToolApproval.toolName,
        args: payload.requireToolApproval.args,
        requiresApproval: true,
      });
    } else if (payload.type === 'approval' && payload.toolCallId) {
      // Durable tool-call step suspending a directly approval-gated tool.
      toolCalls.push({
        toolCallId: payload.toolCallId,
        toolName: payload.toolName,
        args: payload.args,
        requiresApproval: true,
      });
    } else if (payload.toolCallSuspended || payload.toolName || payload.toolCallId) {
      toolCalls.push({
        toolCallId: payload.toolCallId ?? findResumeLabelForStep(existingSnapshot, stepKey),
        toolName: payload.toolName,
        requiresApproval: false,
        suspendPayload: payload.toolCallSuspended,
        ...(payload.__resumeSchema ? { resumeSchema: payload.__resumeSchema } : {}),
      });
    }
  };

  for (const key in existingSnapshot?.context) {
    const step = existingSnapshot?.context[key];
    if (step?.status !== 'suspended') continue;
    const payload = step.suspendPayload;
    if (!payload) continue;

    // A foreach step (e.g. parallel tool calls in the agentic loop) can park several
    // iterations at once, but its step-level suspendPayload only carries the first
    // suspended iteration. The full set lives in `__workflow_meta.foreachOutput`,
    // where each suspended entry keeps its own per-iteration payload — surface every
    // one of them so all pending tool calls are discoverable and resumable.
    const suspendedIterations = getSuspendedForeachIterations(payload);
    if (suspendedIterations.length > 0) {
      for (const iteration of suspendedIterations) {
        collectFromPayload(iteration.suspendPayload, key);
      }
    } else {
      collectFromPayload(payload, key);
    }
  }

  return toolCalls;
}

function getSuspendedForeachIterations(
  payload: Record<string, any>,
): { status: 'suspended'; suspendPayload: Record<string, any> }[] {
  // The default engine persists foreach aggregation as an array; the evented
  // engine persists it as an object keyed by iteration index.
  const foreachOutput = payload.__workflow_meta?.foreachOutput;
  const entries = Array.isArray(foreachOutput)
    ? foreachOutput
    : foreachOutput && typeof foreachOutput === 'object'
      ? Object.values(foreachOutput)
      : [];
  return entries.filter(
    (entry: any): entry is { status: 'suspended'; suspendPayload: Record<string, any> } =>
      entry?.status === 'suspended' && !!entry.suspendPayload,
  );
}

/**
 * Suspend payloads persisted before they carried `toolCallId` only hold the
 * id as the workflow resume label (`resumeLabels[toolCallId] = { stepId }`).
 * Recover it when exactly one label points at the suspended step.
 */
function findResumeLabelForStep(
  existingSnapshot: WorkflowRunState | null | undefined,
  stepId: string,
): string | undefined {
  const labels = Object.entries(existingSnapshot?.resumeLabels ?? {}).filter(([, target]) => target.stepId === stepId);
  return labels.length === 1 ? labels[0]![0] : undefined;
}

export function getSuspendedToolInfo(
  existingSnapshot: WorkflowRunState | null | undefined,
  targetToolCallId?: string,
): { toolCallId?: string; toolName?: string } | undefined {
  const suspendedToolCalls = getSuspendedToolCalls(existingSnapshot);
  // Several tool calls can be parked at once. Never label an explicitly targeted
  // resume with a sibling if this snapshot predates the target's persistence.
  const info =
    targetToolCallId !== undefined
      ? (suspendedToolCalls.find(toolCall => toolCall.toolCallId === targetToolCallId) ?? {
          toolCallId: targetToolCallId,
          toolName: undefined,
        })
      : suspendedToolCalls[0];
  return info ? { toolCallId: info.toolCallId, toolName: info.toolName } : undefined;
}

/** The full scope set a suspended run resolved, persisted beside its stream state. */
export function getSnapshotScopes(
  existingSnapshot: WorkflowRunState | null | undefined,
  agentName: string,
): string[] | undefined {
  for (const key in existingSnapshot?.context) {
    const step = existingSnapshot?.context[key];
    const persisted = step?.status === 'suspended' ? step.suspendPayload?.__resolvedScopes : undefined;
    if (persisted === undefined) continue;
    return readPersistedRunScopes(persisted, {
      text: `Agent "${agentName}": persisted run scopes are malformed; expected an array of strings.`,
      details: { agentName: agentName },
    });
  }
  return undefined;
}

/** Tells the suspensions of a plain run apart: every save of one has the same time, and the next one a new time. */
export function getSuspendedAt(snapshot: WorkflowRunState): number | undefined {
  const steps = Object.values(snapshot.context as Record<string, any>);
  return steps.find(step => step?.status === 'suspended')?.suspendedAt;
}

function getSuspendPayloads(snapshot: WorkflowRunState | null | undefined): Record<string, any>[] {
  const steps = Object.values((snapshot?.context ?? {}) as Record<string, any>);
  return steps
    .filter(step => step?.status === 'suspended' && step.suspendPayload)
    .flatMap(({ suspendPayload }) => [
      suspendPayload,
      // Several tool calls can be parked, each since another moment.
      ...getSuspendedForeachIterations(suspendPayload).map(iteration => iteration.suspendPayload),
    ]);
}

/** The stored messages a parked plain run had read. */
export function getSnapshotConsumedSignalIds(snapshot: WorkflowRunState | null | undefined): string[] {
  return [...new Set(getSuspendPayloads(snapshot).flatMap(payload => payload.__consumedSignalIds ?? []))];
}

/** Whether a parked plain run takes the lease because a workflow or another agent uses its id. */
export function getSnapshotSharesRunId(snapshot: WorkflowRunState | null | undefined): boolean {
  return getSuspendPayloads(snapshot).some(payload => payload.__sharesRunId === true);
}

/** The run-level `returnScorerData` a suspended run started with, persisted beside its stream state. */
export function getSnapshotReturnScorerData(
  existingSnapshot: WorkflowRunState | null | undefined,
): boolean | undefined {
  for (const key in existingSnapshot?.context) {
    const step = existingSnapshot?.context[key];
    const persisted = step?.status === 'suspended' ? step.suspendPayload?.__returnScorerData : undefined;
    if (typeof persisted === 'boolean') return persisted;
  }
  return undefined;
}

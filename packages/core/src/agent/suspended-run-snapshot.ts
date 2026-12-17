import { ErrorCategory, ErrorDomain, MastraError } from '../error';
import type { WorkflowsStorage } from '../storage/domains/workflows/base';
import { getSnapshotMemoryInfo } from '../storage/domains/workflows/snapshot-memory-info';
import type { WorkflowRunState } from '../workflows/types';
import type { AgentListSuspendedRunsOptions, AgentListSuspendedRunsResult, AgentRun, AgentRunToolCall } from './agent';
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

/**
 * Lists the agent runs stored suspended in `workflows`: runs waiting on a tool-call approval or on a
 * tool that called `suspend()`, from the plain agentic loop and the durable one (plus
 * `loopWorkflowName`, the durable loop's name on another engine). `Agent.listSuspendedRuns()` lists
 * its own runs through it.
 *
 * With `agentId`, only runs whose snapshot names that agent are listed. Without it, every agent's
 * runs are, as a host that shows which threads wait on a person needs, whichever agent runs each
 * thread. A listed run does not name its agent, so a host that resumes one finds it with that
 * agent's id first.
 */
export async function listStoredSuspendedRuns(
  workflowsStore: WorkflowsStorage,
  options: AgentListSuspendedRunsOptions & { agentId?: string; loopWorkflowName?: string } = {},
): Promise<AgentListSuspendedRunsResult> {
  const { threadId, resourceId, fromDate, toDate, perPage, page, agentId, loopWorkflowName } = options;

  if (perPage !== undefined && (!Number.isInteger(perPage) || perPage <= 0)) {
    throw new MastraError({
      id: 'AGENT_LIST_SUSPENDED_RUNS_INVALID_PER_PAGE',
      domain: ErrorDomain.AGENT,
      category: ErrorCategory.USER,
      text: 'listSuspendedRuns() requires perPage to be a positive integer.',
      details: { perPage },
    });
  }
  if (page !== undefined && (!Number.isInteger(page) || page < 0)) {
    throw new MastraError({
      id: 'AGENT_LIST_SUSPENDED_RUNS_INVALID_PAGE',
      domain: ErrorDomain.AGENT,
      category: ErrorCategory.USER,
      text: 'listSuspendedRuns() requires page to be a non-negative integer.',
      details: { page },
    });
  }

  // resourceId is a storage column and threadId is a best-effort JSON-path
  // filter, so push both down to narrow the query where the adapter supports
  // them. The in-process checks below stay as the correctness backstop:
  // adapters silently skip filters they can't evaluate (missing column,
  // non-JSON snapshot storage) and return a superset, and rows persisted
  // before the resourceId column was populated carry the resource only in
  // the snapshot. Durable agents persist their agentic loop under a separate
  // workflow name, so query both — otherwise suspended durable runs are
  // never discoverable. Durable wrappers from other engines (e.g. Inngest)
  // namespace that name and advertise it on the runtime agent.
  const storagePageSize = 100;
  const isPaginated = perPage !== undefined && page !== undefined;
  const firstRequestedMatch = isPaginated ? page * perPage : 0;
  const pastLastRequestedMatch = isPaginated ? firstRequestedMatch + perPage : Number.POSITIVE_INFINITY;
  const matchedRuns: AgentRun[] = [];
  let total = 0;

  const workflowNames = new Set(['agentic-loop', DurableStepIds.AGENTIC_LOOP]);
  if (loopWorkflowName) workflowNames.add(loopWorkflowName);

  for (const workflowName of workflowNames) {
    for (let storagePage = 0; ; storagePage++) {
      const { runs: workflowRuns } = await workflowsStore.listWorkflowRuns({
        workflowName,
        status: 'suspended',
        resourceId,
        threadId,
        fromDate,
        toDate,
        perPage: storagePageSize,
        page: storagePage,
      });

      for (const run of workflowRuns) {
        let snapshot = run.snapshot;
        if (typeof snapshot === 'string') {
          try {
            snapshot = JSON.parse(snapshot) as WorkflowRunState;
          } catch {
            continue;
          }
        }
        if (snapshot?.status !== 'suspended') continue;

        // Snapshots persist the owning agent's id, so runs started by other
        // agents sharing the same agentic-loop snapshot storage are skipped.
        // Default-deny: a snapshot whose owning agent id is missing or does not
        // match is not surfaced, so runs cannot leak across agents.
        if (agentId !== undefined && getSnapshotAgentId(snapshot) !== agentId) continue;

        // thread/resource info travels in the suspended stream state; the run row's
        // resourceId column is used as the primary source when present.
        const memoryInfo = getSnapshotMemoryInfo(snapshot);
        const runThreadId = memoryInfo?.threadId;
        const runResourceId = run.resourceId ?? memoryInfo?.resourceId;
        if (threadId && runThreadId !== threadId) continue;
        if (resourceId && runResourceId !== resourceId) continue;

        // Storage pagination bounds candidate snapshots. Filtered output
        // pagination still needs to scan every batch to return an exact total.
        const matchingIndex = total++;
        if (matchingIndex < firstRequestedMatch || matchingIndex >= pastLastRequestedMatch) continue;

        matchedRuns.push({
          runId: run.runId,
          status: 'suspended',
          threadId: runThreadId,
          resourceId: runResourceId,
          suspendedAt: run.updatedAt,
          toolCalls: getSuspendedToolCalls(snapshot),
        });
      }

      if (workflowRuns.length < storagePageSize) break;
    }
  }

  return { runs: matchedRuns, total };
}

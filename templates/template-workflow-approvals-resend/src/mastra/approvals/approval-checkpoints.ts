import type { Mastra } from '@mastra/core/mastra';
import type { WorkflowRunState } from '@mastra/core/workflows';
import { recoveryIO } from '../recovery-io.ts';

/** Correlation evidence persisted by the native approval step. */
export interface ApprovalCheckpoint {
  /** Registered Mastra workflow ID. */
  workflowId: string;
  /** Original persisted run ID. */
  runId: string;
  /** Plain top-level approval step ID. */
  stepId: string;
  /** Durable approval request ID, also used as the plain resume reference. */
  approvalId: string;
  /** Digest of the immutable operation, retained in suspension and step output. */
  operationDigest: string;
}

/** Durable snapshot classification. Consumed checkpoints must never be dispatched again. */
export type CheckpointState = 'missing' | 'suspended' | 'accepted' | 'consumed' | 'canceled' | 'incompatible';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Matches the evidence shared by native suspension and successful approval-step output.
 * @param value Persisted step payload or output to inspect.
 * @param checkpoint Expected approval identity and immutable operation digest.
 */
export function matchesApprovalEvidence(value: unknown, checkpoint: ApprovalCheckpoint): boolean {
  return (
    isRecord(value) &&
    value.approvalId === checkpoint.approvalId &&
    value.operationDigest === checkpoint.operationDigest
  );
}

function isValidCheckpoint(checkpoint: ApprovalCheckpoint): boolean {
  return [
    checkpoint.workflowId,
    checkpoint.runId,
    checkpoint.stepId,
    checkpoint.approvalId,
    checkpoint.operationDigest,
  ].every(value => typeof value === 'string' && value.length > 0);
}

function classify(snapshot: WorkflowRunState, checkpoint: ApprovalCheckpoint): CheckpointState {
  if (snapshot.runId !== checkpoint.runId || snapshot.parentWorkflow) return 'incompatible';

  // Only plain top-level native steps are supported. Nested/foreach paths require their own contract.
  const topLevelIndex = snapshot.serializedStepGraph.findIndex(
    entry => entry.type === 'step' && entry.step.id === checkpoint.stepId,
  );
  const topLevelStep = snapshot.serializedStepGraph[topLevelIndex];
  if (!topLevelStep || topLevelStep.type !== 'step' || topLevelStep.step.component === 'WORKFLOW') {
    return 'incompatible';
  }
  const step: unknown = snapshot.context[checkpoint.stepId];
  if (!isRecord(step)) return 'incompatible';

  if (
    (snapshot.status === 'suspended' || snapshot.status === 'canceled') &&
    step.status === 'suspended' &&
    step.resumePayload === undefined &&
    matchesApprovalEvidence(step.suspendPayload, checkpoint) &&
    snapshot.suspendedPaths[checkpoint.stepId]?.length === 1 &&
    snapshot.suspendedPaths[checkpoint.stepId][0] === topLevelIndex
  ) {
    return snapshot.status === 'canceled' ? 'canceled' : 'suspended';
  }

  // The recovery worker's periodic Mastra sweep restarts interrupted native runs under a run lease.
  // Accepted resume data keeps this dispatch pending without sending another native resume.
  if (step.resumePayload !== checkpoint.approvalId) return 'incompatible';
  if (
    snapshot.status === 'running' &&
    step.status === 'running' &&
    matchesApprovalEvidence(step.suspendPayload, checkpoint) &&
    snapshot.activeStepsPath[checkpoint.stepId]?.length === 1 &&
    snapshot.activeStepsPath[checkpoint.stepId][0] === topLevelIndex
  ) {
    return 'accepted';
  }
  // Mastra removes suspendPayload on completion. The step's output retains correlation.
  if (step.status === 'success' && matchesApprovalEvidence(step.output, checkpoint)) {
    return 'consumed';
  }
  return 'incompatible';
}

/** Reads only persisted Mastra state, never the in-memory run fallback. */
export class ApprovalCheckpoints {
  private readonly mastra: Mastra;

  /** @param mastra Runtime registering the original workflows and durable workflow storage. */
  constructor(mastra: Mastra) {
    this.mastra = mastra;
  }

  /** Resolves the native store before another operation acquires an application transaction. */
  async workflowStore() {
    const store = await this.mastra.getStorage()?.getStore('workflows');
    if (!store) throw new Error('Durable workflow storage is required');
    return store;
  }

  /**
   * Classifies a checkpoint from durable storage without using an in-memory run fallback.
   * @param checkpoint Exact workflow, run, step and approval evidence to verify.
   */
  async read(checkpoint: ApprovalCheckpoint): Promise<CheckpointState> {
    if (!isValidCheckpoint(checkpoint)) return 'incompatible';
    const workflow = Object.values(this.mastra.listWorkflows()).find(
      candidate => candidate.id === checkpoint.workflowId,
    );
    if (!workflow || workflow.id !== checkpoint.workflowId) return 'incompatible';
    return recoveryIO('read', async () => {
      const store = await this.workflowStore();
      const snapshot = await store.loadWorkflowSnapshot({
        workflowName: checkpoint.workflowId,
        runId: checkpoint.runId,
      });
      return snapshot ? classify(snapshot, checkpoint) : 'missing';
    });
  }

  /** Cancels only the original matching suspension and verifies durable native cancellation. */
  async cancel(checkpoint: ApprovalCheckpoint): Promise<CheckpointState> {
    const before = await this.read(checkpoint);
    if (before !== 'suspended') return before;
    const workflow = this.mastra.getWorkflowById(checkpoint.workflowId);
    try {
      await recoveryIO('write', async signal => {
        const run = await workflow.createRun({ runId: checkpoint.runId });
        signal?.throwIfAborted();
        await run.cancel();
      });
    } catch {
      const after = await this.read(checkpoint);
      if (after === 'canceled') return after;
      throw new Error('Native approval cancellation failed');
    }
    const after = await this.read(checkpoint);
    if (after === 'suspended') throw new Error('Native approval cancellation is not yet persisted');
    return after;
  }

  /**
   * Resumes only a matching durable suspension. Decision authorization belongs to the approval step.
   * @param checkpoint Exact original checkpoint. Consumed work is never dispatched again.
   * @param reference Plain approval ID string, not a decision payload or signed token.
   */
  async resume(
    checkpoint: ApprovalCheckpoint,
    reference: string,
    stillOwnsClaim?: () => Promise<boolean>,
  ): Promise<CheckpointState> {
    if (typeof reference !== 'string' || reference !== checkpoint.approvalId) return 'incompatible';
    const handoff = await recoveryIO('handoff', async signal => {
      const before = await this.read(checkpoint);
      if (before !== 'suspended') return { state: before };
      signal?.throwIfAborted();
      const workflow = this.mastra.getWorkflowById(checkpoint.workflowId);
      const run = await workflow.createRun({ runId: checkpoint.runId });
      if (stillOwnsClaim && !(await stillOwnsClaim())) return { state: 'suspended' as const };
      signal?.throwIfAborted();
      return { run };
    });
    if (!handoff.run) return handoff.state;
    try {
      await handoff.run.resume({ step: checkpoint.stepId, resumeData: reference });
    } catch {
      // The caller may have missed an accepted handoff. Inspect durable progress first.
      const after = await this.read(checkpoint);
      if (after === 'accepted' || after === 'consumed') return after;
      throw new Error('Native approval resume failed');
    }
    return this.read(checkpoint);
  }
}

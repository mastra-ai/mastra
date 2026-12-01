import { emitApprovalEvent, type ApprovalEvent } from './events.ts';
import type { ApprovalCheckpoint, ApprovalCheckpoints } from './approval-checkpoints.ts';
import { ApprovalDecisionIncompatible, type ApprovalService } from './service.ts';
import { ApprovalRepository, DISPATCHES, type ResumeDispatch } from './repository.ts';

const MAX_DISPATCH_ATTEMPTS = 8;

interface PendingResume {
  claimVersion: number;
  checkpoint: ApprovalCheckpoint;
  settled: boolean;
}

/** Claims durable decisions and reconciles native handoff before any retry. */
export class ResumeCoordinator {
  private readonly pendingResumes = new Map<string, PendingResume>();
  private readonly options: {
    repository: ApprovalRepository;
    checkpoints: ApprovalCheckpoints;
    service: ApprovalService;
    now?: () => number;
    log?: (event: ApprovalEvent) => void;
  };
  constructor(options: {
    repository: ApprovalRepository;
    checkpoints: ApprovalCheckpoints;
    service: ApprovalService;
    now?: () => number;
    log?: (event: ApprovalEvent) => void;
  }) {
    this.options = options;
  }

  private time(): number {
    const now = (this.options.now ?? Date.now)();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('Invalid approval clock');
    return now;
  }

  /** Runs after notification reconciliation in the serialized approval pass. */
  async reconcile(): Promise<void> {
    const rows = await this.options.repository.dispatches();
    const active = new Set(rows.map(row => row.approvalId));
    for (const id of this.pendingResumes.keys()) {
      if (!active.has(id)) this.pendingResumes.delete(id);
    }
    const exhausted = await this.options.repository.exhaustedResumes();
    for (const row of [...rows, ...exhausted]) {
      try {
        if (row.state === 'attention_required') await this.reconcileExhaustedResume(row);
        else await this.dispatch(row);
      } catch {
        emitApprovalEvent(this.options.log, {
          approvalId: row.approvalId,
          event: 'dispatch-reconciliation-failed',
          category: 'storage-or-checkpoint',
        });
      }
    }
  }

  private async reconcileExhaustedResume(row: ResumeDispatch): Promise<void> {
    const { service, checkpoints } = this.options;
    const request = await service.recorded(row, row.approvalId);
    const { workflowId, runId, stepId, operationDigest, id: approvalId } = request;
    if ((await checkpoints.read({ workflowId, runId, stepId, operationDigest, approvalId })) === 'consumed') {
      await this.finish(row, 'resumed', null);
    }
  }

  private async dispatch(previous: ResumeDispatch): Promise<void> {
    const { repository, checkpoints } = this.options;
    const pending = this.pendingResumes.get(previous.approvalId);
    if (pending && previous.state === 'dispatching' && pending.claimVersion === previous.claimVersion) {
      await this.reconcileResume(previous, pending);
      return;
    }
    if (pending) this.pendingResumes.delete(previous.approvalId);

    const claimed = await repository.transaction(async ops => {
      const row = await ops.findOne<ResumeDispatch>(DISPATCHES, { approvalId: previous.approvalId });
      const now = this.time();
      if (
        !row ||
        !['queued', 'dispatching', 'retry_due'].includes(row.state) ||
        (row.state === 'dispatching' && (row.claimExpiresAt ?? 0) > now) ||
        (row.state === 'retry_due' && (row.nextAttemptAt ?? 0) > now)
      )
        return null;
      const canAttempt = row.attempts < MAX_DISPATCH_ATTEMPTS;
      const claim: ResumeDispatch = {
        ...row,
        state: 'dispatching',
        attempts: canAttempt ? row.attempts + 1 : row.attempts,
        claimVersion: row.claimVersion + 1,
        claimExpiresAt: now + 30_000,
        nextAttemptAt: null,
        errorCategory: null,
      };
      return (await ops.updateMany(
        DISPATCHES,
        { approvalId: row.approvalId, state: row.state, claimVersion: row.claimVersion },
        claim,
      )) === 1
        ? { claim, canAttempt }
        : null;
    });
    if (!claimed) return;
    const { claim, canAttempt } = claimed;
    emitApprovalEvent(this.options.log, {
      approvalId: claim.approvalId,
      event: 'dispatch-started',
      at: this.time(),
      category: claim.action === 'resume' || claim.action === 'cancel' ? claim.action : 'invalid-action',
    });
    if (claim.action !== 'resume' && claim.action !== 'cancel') {
      await this.finish(claim, 'attention_required', 'decision-incompatible');
      return;
    }
    let request;
    try {
      request =
        claim.action === 'cancel'
          ? await this.options.service.recordedCancellation(claim, claim.approvalId)
          : await this.options.service.recorded(claim, claim.approvalId);
    } catch (error) {
      if (error instanceof ApprovalDecisionIncompatible)
        await this.finish(claim, 'attention_required', 'decision-incompatible');
      else if (!canAttempt) throw error;
      else await this.retry(claim, 'decision-lookup-failed');
      return;
    }
    const { workflowId, runId, stepId, operationDigest } = request;
    const checkpoint = { workflowId, runId, stepId, operationDigest, approvalId: request.id };
    try {
      let state = await checkpoints.read(checkpoint);
      if (state === 'suspended') {
        if (!canAttempt) {
          await this.finish(claim, 'attention_required', 'attempt-limit-reached');
          return;
        }
        if (claim.action === 'resume') {
          this.startResume(claim, checkpoint);
          return;
        }
        state = await checkpoints.cancel(checkpoint);
      }
      if (claim.action === 'resume' && state === 'accepted') return;
      if (state === (claim.action === 'cancel' ? 'canceled' : 'consumed'))
        await this.finish(claim, claim.action === 'cancel' ? 'canceled' : 'resumed', null);
      else await this.finish(claim, 'attention_required', 'checkpoint-incompatible');
    } catch (error) {
      // An exhausted claim needs durable evidence before it can leave reconciliation.
      if (!canAttempt) throw error;
      // A thrown response can hide an accepted native handoff. Storage evidence wins.
      try {
        const state = await checkpoints.read(checkpoint);
        if (state === (claim.action === 'cancel' ? 'canceled' : 'consumed')) {
          await this.finish(claim, claim.action === 'cancel' ? 'canceled' : 'resumed', null);
          return;
        }
        if (claim.action === 'resume' && state === 'accepted') return;
        if (state !== 'suspended') {
          await this.finish(claim, 'attention_required', 'checkpoint-incompatible');
          return;
        }
      } catch {
        /* Retry bounded storage/native uncertainty, retaining the committed decision. */
      }
      await this.retry(claim, claim.action === 'cancel' ? 'native-cancel-failed' : 'native-resume-failed');
    }
  }

  private startResume(claim: ResumeDispatch, checkpoint: ApprovalCheckpoint): void {
    const pending: PendingResume = { claimVersion: claim.claimVersion, checkpoint, settled: false };
    this.pendingResumes.set(claim.approvalId, pending);
    // The execution promise may outlive the lease. Only reconciliation writes dispatch state.
    const settle = () => {
      pending.settled = true;
    };
    const stillOwnsClaim = async () => {
      const current = await this.options.repository.dispatch(claim.approvalId);
      return (
        current?.state === 'dispatching' &&
        current.claimVersion === claim.claimVersion &&
        this.time() < (current.claimExpiresAt ?? 0)
      );
    };
    void this.options.checkpoints.resume(checkpoint, claim.approvalId, stillOwnsClaim).then(settle, settle);
  }

  private async reconcileResume(claim: ResumeDispatch, pending: PendingResume): Promise<void> {
    // Once the claim expires, an unfinished reopen cannot authorize a native resume.
    // A native call already started still has Mastra's persisted run compare-and-set.
    const waiting = !pending.settled && this.time() < (claim.claimExpiresAt ?? 0);
    const state = await this.options.checkpoints.read(pending.checkpoint).catch(error => {
      if (waiting || claim.attempts >= MAX_DISPATCH_ATTEMPTS) throw error;
      return undefined;
    });
    if (state === 'consumed') await this.finish(claim, 'resumed', null);
    else if (state === 'accepted' || waiting) return;
    else if (state === 'suspended' || state === undefined) await this.retry(claim, 'native-resume-failed');
    else await this.finish(claim, 'attention_required', 'checkpoint-incompatible');
    this.pendingResumes.delete(claim.approvalId);
  }

  private async retry(claim: ResumeDispatch, category: string): Promise<void> {
    await this.finish(claim, claim.attempts >= MAX_DISPATCH_ATTEMPTS ? 'attention_required' : 'retry_due', category);
  }

  private async finish(claim: ResumeDispatch, state: ResumeDispatch['state'], category: string | null): Promise<void> {
    const changed = await this.options.repository.transaction(async ops => {
      return await ops.updateMany(
        DISPATCHES,
        { approvalId: claim.approvalId, state: claim.state, claimVersion: claim.claimVersion },
        {
          state,
          claimExpiresAt: null,
          errorCategory: category,
          nextAttemptAt:
            state === 'retry_due' ? this.time() + Math.min(60_000, 1_000 * 2 ** Math.min(claim.attempts - 1, 6)) : null,
        },
      );
    });
    if (changed === 1)
      emitApprovalEvent(this.options.log, {
        approvalId: claim.approvalId,
        event: 'dispatch-result',
        at: this.time(),
        category: category ?? state,
      });
  }
}

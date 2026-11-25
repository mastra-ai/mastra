import { emitApprovalEvent, type ApprovalEvent } from './events.ts';
import type { ApprovalCheckpoints } from './approval-checkpoints.ts';
import { ApprovalDecisionIncompatible, type ApprovalService } from './service.ts';
import { ApprovalRepository, DISPATCHES, type ResumeDispatch } from './repository.ts';

/** Claims durable decisions and reconciles native handoff before any retry. */
export class ResumeCoordinator {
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

  /** Called by the same serialized worker that owns notifications and native recovery. */
  async reconcile(): Promise<void> {
    for (const row of await this.options.repository.dispatches()) {
      try {
        await this.dispatch(row);
      } catch {
        emitApprovalEvent(this.options.log, {
          approvalId: row.approvalId,
          event: 'dispatch-reconciliation-failed',
          category: 'storage-or-checkpoint',
        });
      }
    }
  }

  private async dispatch(previous: ResumeDispatch): Promise<void> {
    const { repository, checkpoints } = this.options;
    const claim = await repository.transaction(async ops => {
      const row = await ops.findOne<ResumeDispatch>(DISPATCHES, { approvalId: previous.approvalId });
      const now = this.time();
      if (
        !row ||
        !['queued', 'dispatching', 'retry_due'].includes(row.state) ||
        (row.state === 'dispatching' && (row.claimExpiresAt ?? 0) > now) ||
        (row.state === 'retry_due' && (row.nextAttemptAt ?? 0) > now)
      )
        return null;
      const next: ResumeDispatch = {
        ...row,
        state: 'dispatching',
        attempts: row.attempts + 1,
        claimVersion: row.claimVersion + 1,
        claimExpiresAt: now + 30_000,
        nextAttemptAt: null,
        errorCategory: null,
      };
      return (await ops.updateMany(
        DISPATCHES,
        { approvalId: row.approvalId, state: row.state, claimVersion: row.claimVersion },
        next,
      )) === 1
        ? next
        : null;
    });
    if (!claim) return;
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
      else await this.retry(claim, 'decision-lookup-failed');
      return;
    }
    const checkpoint = { ...request, approvalId: request.id };
    try {
      let state = await checkpoints.read(checkpoint);
      if (state === 'suspended')
        state =
          claim.action === 'cancel'
            ? await checkpoints.cancel(checkpoint)
            : await checkpoints.resume(checkpoint, request.id);
      if (state === (claim.action === 'cancel' ? 'canceled' : 'consumed'))
        await this.finish(claim, claim.action === 'cancel' ? 'canceled' : 'resumed', null);
      else await this.finish(claim, 'attention_required', 'checkpoint-incompatible');
    } catch {
      // A thrown response can hide an accepted native handoff. Storage evidence wins.
      try {
        const state = await checkpoints.read(checkpoint);
        if (state === (claim.action === 'cancel' ? 'canceled' : 'consumed')) {
          await this.finish(claim, claim.action === 'cancel' ? 'canceled' : 'resumed', null);
          return;
        }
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

  private async retry(claim: ResumeDispatch, category: string): Promise<void> {
    await this.finish(claim, claim.attempts >= 8 ? 'attention_required' : 'retry_due', category);
  }

  private async finish(claim: ResumeDispatch, state: ResumeDispatch['state'], category: string | null): Promise<void> {
    const changed = await this.options.repository.transaction(async ops => {
      return await ops.updateMany(
        DISPATCHES,
        { approvalId: claim.approvalId, state: 'dispatching', claimVersion: claim.claimVersion },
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

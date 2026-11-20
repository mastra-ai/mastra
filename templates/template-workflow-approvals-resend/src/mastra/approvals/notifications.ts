import type { ApprovalCheckpoints } from './approval-checkpoints.ts';
import { renderApprovalEmail } from './email.ts';
import { digest } from './policy.ts';
import {
  ApprovalRepository,
  NOTIFICATIONS,
  REQUESTS,
  type ApprovalNotification,
  type ApprovalRequest,
} from './repository.ts';
import type { ApprovalEmailAdapter, ApprovalEmailPayload, EmailSendResult } from './resend.ts';
import type { ApprovalService } from './service.ts';

/** Resend retains a key for 24 hours from first acceptance; start conservatively before any I/O. */
export const PROVIDER_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Token-free notification lifecycle events. */
export interface NotificationEvent {
  approvalId: string;
  event: string;
  category?: string;
}

/** Recovers durable suspensions and sends bounded, stable notification attempts. Never resumes workflows. */
export class NotificationCoordinator {
  private readonly options: {
    repository: ApprovalRepository;
    service: ApprovalService;
    checkpoints: Pick<ApprovalCheckpoints, 'read'>;
    email: ApprovalEmailAdapter;
    sender: string;
    now?: () => number;
    timeoutMs?: number;
    leaseMs?: number;
    render?: typeof renderApprovalEmail;
    log?: (event: NotificationEvent) => void;
  };
  private readonly timeoutMs: number;
  private readonly leaseMs: number;
  private active?: Promise<void>;

  constructor(options: NotificationCoordinator['options']) {
    if (!options.sender.trim() || /[\r\n]/.test(options.sender))
      throw new Error('Invalid approval email configuration');
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.leaseMs = options.leaseMs ?? this.timeoutMs + 5_000;
    if (
      !Number.isSafeInteger(this.timeoutMs) ||
      this.timeoutMs <= 0 ||
      this.timeoutMs > 60_000 ||
      !Number.isSafeInteger(this.leaseMs) ||
      this.leaseMs <= this.timeoutMs
    )
      throw new Error('Invalid notification timing');
    this.options = options;
  }

  private time(): number {
    const value = (this.options.now ?? Date.now)();
    if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid approval clock');
    return value;
  }

  /** Joins a running pass; durable claims also fence independent coordinator instances. */
  reconcile(): Promise<void> {
    return (this.active ??= this.pass().finally(() => {
      this.active = undefined;
    }));
  }

  private async pass(): Promise<void> {
    for (const request of await this.options.repository.unresolved()) {
      try {
        await this.deliver(request);
      } catch {
        this.emit(request.id, 'reconciliation-failed', 'storage-or-checkpoint');
      }
    }
  }

  private emit(approvalId: string, event: string, category?: string): void {
    // A logging integration must never be able to change the delivery result.
    try {
      this.options.log?.({ approvalId, event, ...(category ? { category } : {}) });
    } catch {
      /* no raw errors */
    }
  }

  private async attention(id: string, category: string): Promise<void> {
    const changed = await this.options.repository.transaction(async ops => {
      const row = await ops.findOne<ApprovalNotification>(NOTIFICATIONS, { approvalId: id });
      if (
        row &&
        ['blocked', 'queued', 'retry_due', 'sending'].includes(row.state) &&
        (row.state !== 'sending' || (row.claimExpiresAt ?? 0) <= this.time())
      ) {
        return (
          (await ops.updateMany(
            NOTIFICATIONS,
            { approvalId: id, state: row.state, claimVersion: row.claimVersion },
            { state: 'attention_required', errorCategory: category },
          )) === 1
        );
      }
      return false;
    });
    if (changed) this.emit(id, 'attention-required', category);
  }

  private async deliver(initial: ApprovalRequest): Promise<void> {
    const { repository, service, checkpoints, email } = this.options;
    if (this.time() >= initial.expiresAt) {
      await service.close(initial.id, 'expired');
      return;
    }
    if (initial.state === 'awaiting_suspension') await service.activate(initial.id);
    const request = await repository.get(initial.id);
    if (!request || request.state !== 'pending') return;
    const previous = await repository.notification(request.id);
    if (!previous || ['accepted', 'attention_required', 'closed', 'blocked'].includes(previous.state)) return;
    const now = this.time();
    if (previous.state === 'sending' && (previous.claimExpiresAt ?? 0) > now) return;
    if (previous.state === 'retry_due' && (previous.nextAttemptAt ?? 0) > now) return;
    // A queued row cannot rely on the activation's earlier checkpoint read.
    if ((await checkpoints.read({ ...request, approvalId: request.id })) !== 'suspended') {
      await this.attention(request.id, 'checkpoint-unavailable');
      return;
    }
    if (this.time() >= request.expiresAt) {
      await service.close(request.id, 'expired');
      return;
    }
    let payload: ApprovalEmailPayload;
    try {
      const links = await service.links(request.id);
      const content = await (this.options.render ?? renderApprovalEmail)({
        title: request.proposal.title,
        description: request.proposal.description,
        ...(request.proposal.proposedContent === undefined
          ? {}
          : { proposedContent: request.proposal.proposedContent }),
        ...(request.proposal.details ? { details: request.proposal.details } : {}),
        workflowName: request.workflowId,
        expiresAt: request.expiresAt,
        approveUrl: links.approve,
        declineUrl: links.decline,
      });
      payload = {
        from: previous.frozenInputs?.sender ?? this.options.sender,
        to: request.proposal.reviewerEmail,
        subject: request.proposal.title,
        ...content,
      };
    } catch {
      if (this.time() >= request.expiresAt) await service.close(request.id, 'expired');
      else await this.attention(request.id, 'payload-unavailable');
      return;
    }
    const fingerprint = 'approval-email-v1:' + digest(payload);
    if (
      (previous.payloadFingerprint && previous.payloadFingerprint !== fingerprint) ||
      (previous.providerIdentity && previous.providerIdentity !== email.identity)
    ) {
      await this.attention(request.id, 'payload-or-provider-changed');
      return;
    }
    // Rendering and native snapshot I/O can consume time. Recheck both before the claim transaction.
    if ((await checkpoints.read({ ...request, approvalId: request.id })) !== 'suspended') {
      await this.attention(request.id, 'checkpoint-unavailable');
      return;
    }
    const claimed = await repository.transaction(async ops => {
      const current = await ops.findOne<ApprovalRequest>(REQUESTS, { id: request.id });
      const row = await ops.findOne<ApprovalNotification>(NOTIFICATIONS, { approvalId: request.id });
      const at = this.time();
      if (!current || !row || current.state !== 'pending') return null;
      if (
        current.proposalDigest !== request.proposalDigest ||
        digest(current.proposal) !== request.proposalDigest ||
        digest(current.proposal.operation) !== current.operationDigest
      )
        return null;
      if (at >= current.expiresAt) {
        await ops.updateMany(REQUESTS, { id: current.id, state: 'pending' }, { state: 'expired' });
        await ops.updateMany(NOTIFICATIONS, { approvalId: current.id }, { state: 'closed' });
        return { closed: true };
      }
      if (
        row.claimVersion !== previous.claimVersion ||
        !['queued', 'retry_due', 'sending'].includes(row.state) ||
        (row.state === 'sending' && (row.claimExpiresAt ?? 0) > at) ||
        (row.state === 'retry_due' && (row.nextAttemptAt ?? 0) > at)
      )
        return null;
      const firstAttemptAt = row.firstAttemptAt ?? at;
      const cutoff = Math.min(current.expiresAt, firstAttemptAt + PROVIDER_WINDOW_MS);
      if (at + this.timeoutMs >= cutoff) {
        await ops.updateMany(
          NOTIFICATIONS,
          { approvalId: current.id, claimVersion: row.claimVersion },
          { state: 'attention_required', errorCategory: 'retry-window-ended' },
        );
        return { attention: 'retry-window-ended' };
      }
      const claim: ApprovalNotification = {
        ...row,
        state: 'sending',
        firstAttemptAt,
        nextAttemptAt: null,
        claimExpiresAt: Math.min(at + this.leaseMs, cutoff),
        claimVersion: row.claimVersion + 1,
        attempts: row.attempts + 1,
        providerKey: row.providerKey ?? `approval/${current.id}/notification/v1`,
        providerIdentity: email.identity,
        payloadFingerprint: fingerprint,
        frozenInputs: row.frozenInputs ?? { version: 1, sender: this.options.sender },
      };
      if (
        (await ops.updateMany(
          NOTIFICATIONS,
          { approvalId: current.id, state: row.state, claimVersion: row.claimVersion },
          claim,
        )) !== 1
      )
        return null;
      return { claim, cutoff };
    });
    if (!claimed) return;
    if ('closed' in claimed) {
      this.emit(request.id, 'notification-closed');
      return;
    }
    if ('attention' in claimed) {
      this.emit(request.id, 'attention-required', claimed.attention);
      return;
    }
    // Include transaction latency in the bounded attempt, without resetting the first-attempt clock.
    const remaining = claimed.cutoff - this.time() - 1;
    if (remaining < this.timeoutMs) {
      await this.finish(request, claimed.claim, { status: 'stop', category: 'configuration' }, 'retry-window-ended');
      return;
    }
    this.emit(request.id, 'send-started');
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let outcome: EmailSendResult;
    try {
      outcome = await Promise.race([
        Promise.resolve()
          .then(() => email.send(payload, { idempotencyKey: claimed.claim.providerKey!, signal: abort.signal }))
          .catch((): EmailSendResult => ({ status: 'retry', category: 'transport-ambiguous' })),
        new Promise<EmailSendResult>(resolve => {
          timer = setTimeout(() => {
            abort.abort();
            resolve({ status: 'retry', category: 'transport-ambiguous' });
          }, this.timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    await this.finish(request, claimed.claim, outcome);
  }

  private async finish(
    request: ApprovalRequest,
    claim: ApprovalNotification,
    outcome: EmailSendResult,
    overrideCategory?: string,
  ): Promise<void> {
    const event = await this.options.repository.transaction(async ops => {
      const row = await ops.findOne<ApprovalNotification>(NOTIFICATIONS, { approvalId: request.id });
      const current = await ops.findOne<ApprovalRequest>(REQUESTS, { id: request.id });
      if (!row || !current || row.claimVersion !== claim.claimVersion) return null;
      const now = this.time();
      // A decision closing the notification wins; acceptance is still durable delivery evidence.
      if (outcome.status === 'accepted') {
        const expired = current.state === 'pending' && now >= current.expiresAt;
        if (expired) await ops.updateMany(REQUESTS, { id: current.id, state: 'pending' }, { state: 'expired' });
        await ops.updateMany(
          NOTIFICATIONS,
          { approvalId: request.id, claimVersion: claim.claimVersion },
          {
            acceptedId: outcome.id,
            state: expired ? 'closed' : current.state === 'pending' && row.state === 'sending' ? 'accepted' : row.state,
            claimExpiresAt: null,
            errorCategory: null,
          },
        );
        return { name: 'provider-accepted' };
      }
      if (row.state !== 'sending') return null;
      if (current.state !== 'pending' || now >= current.expiresAt) {
        if (current.state === 'pending')
          await ops.updateMany(REQUESTS, { id: current.id, state: 'pending' }, { state: 'expired' });
        await ops.updateMany(
          NOTIFICATIONS,
          { approvalId: request.id, claimVersion: claim.claimVersion },
          { state: 'closed', claimExpiresAt: null },
        );
        return { name: 'notification-closed' };
      }
      const next = now + Math.min(60_000, 1_000 * 2 ** Math.min(claim.attempts - 1, 6));
      const retry =
        outcome.status === 'retry' &&
        next + this.timeoutMs < Math.min(current.expiresAt, claim.firstAttemptAt! + PROVIDER_WINDOW_MS);
      const category =
        overrideCategory ?? (outcome.status === 'retry' && !retry ? 'retry-window-ended' : outcome.category);
      const changed = await ops.updateMany(
        NOTIFICATIONS,
        { approvalId: request.id, claimVersion: claim.claimVersion, state: 'sending' },
        {
          state: retry ? 'retry_due' : 'attention_required',
          nextAttemptAt: retry ? next : null,
          claimExpiresAt: null,
          errorCategory: category,
        },
      );
      return changed === 1 ? { name: retry ? 'retry-scheduled' : 'attention-required', category } : null;
    });
    if (event) this.emit(request.id, event.name, 'category' in event ? event.category : undefined);
  }
}

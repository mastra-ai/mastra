import { setTimeout as delay } from 'node:timers/promises';
import { RecoveryIOError, recoveryIO } from '../recovery-io.ts';
import { emitApprovalEvent, type ApprovalEvent } from './events.ts';
import type { ApprovalCheckpoints } from './approval-checkpoints.ts';
import { renderApprovalEmail } from './email.ts';
import { digest } from './policy.ts';
import {
  ApprovalRepository,
  NOTIFICATIONS,
  PROVIDER_PAUSES,
  REQUESTS,
  type ProviderPause,
  type ApprovalNotification,
  type ApprovalRequest,
  type ApprovalRequestMetadata,
} from './repository.ts';
import type { ApprovalEmailAdapter, ApprovalEmailPayload, EmailSendResult } from './resend.ts';
import { ApprovalLinksUnavailable, type ApprovalService } from './service.ts';

/** Resend retains a key for 24 hours from first acceptance; start conservatively before any I/O. */
export const PROVIDER_WINDOW_MS = 24 * 60 * 60 * 1000;
const UTC_DAY_MS = 86_400_000;
const DELIVERY_CONCURRENCY = 4;
// Resend's default team limit is 10 requests per second. Pace starts independently of response latency.
const SEND_INTERVAL_MS = 100;
/** Token-free notification lifecycle events. */
export type NotificationEvent = ApprovalEvent;

function scheduleTimeout(expire: () => void, timeoutMs: number): () => void {
  const timer = setTimeout(expire, timeoutMs);
  return () => clearTimeout(timer);
}

const sendPacing = {
  now: () => performance.now(),
  wait: (ms: number) => delay(ms),
};

function nextUtcMidnight(at: number): number {
  return (Math.floor(at / UTC_DAY_MS) + 1) * UTC_DAY_MS;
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
    scheduleTimeout?: typeof scheduleTimeout;
    pacing?: typeof sendPacing;
    render?: typeof renderApprovalEmail;
    log?: (event: NotificationEvent) => void;
  };
  private readonly timeoutMs: number;
  private readonly leaseMs: number;
  private active?: Promise<void>;
  private sendSlot = Promise.resolve();
  private nextSendAt = 0;
  private providerRetryAt = 0;
  private dailyQuotaRetryAt = 0;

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

  private observePause(pause: ProviderPause | null): void {
    if (!pause) return;
    this.providerRetryAt = Math.max(this.providerRetryAt, pause.rateLimitRetryAt);
    this.dailyQuotaRetryAt = Math.max(this.dailyQuotaRetryAt, pause.dailyQuotaRetryAt);
  }

  private async pass(): Promise<void> {
    this.observePause(await this.options.repository.providerPause(this.options.email.identity));
    const now = this.time();
    const pause =
      now < this.dailyQuotaRetryAt
        ? { expiresBy: now + this.timeoutMs, firstAttemptBy: now + this.timeoutMs - PROVIDER_WINDOW_MS }
        : undefined;
    const requests = this.options.repository.unresolved(now, pause);
    const results = await Promise.allSettled(
      Array.from({ length: DELIVERY_CONCURRENCY }, async () => {
        for await (const request of requests) {
          try {
            await this.deliver(request);
          } catch {
            this.emit(request.id, 'reconciliation-failed', 'storage-or-checkpoint');
          }
        }
      }),
    );
    // Drain work already in progress if reading another page fails.
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }

  private emit(approvalId: string, event: string, category?: string, at?: number): void {
    const { log } = this.options;
    if (!log) return;
    try {
      at ??= this.time();
    } catch {
      // The event can still be logged without a diagnostic timestamp.
    }
    emitApprovalEvent(log, { approvalId, event, category, at });
  }

  private async attention(observed: ApprovalNotification, category: string): Promise<void> {
    const { approvalId, state, claimVersion } = observed;
    const changed = await this.options.repository.transaction(ops =>
      ops.updateMany(
        NOTIFICATIONS,
        { approvalId, state, claimVersion },
        { state: 'attention_required', errorCategory: category },
      ),
    );
    if (changed === 1) this.emit(approvalId, 'attention-required', category);
  }

  private retryWindowEnded(firstAttemptAt: number | null, expiresAt: number, at: number): boolean {
    // A send with no uncertain predecessor can use the remaining lifetime as its timeout.
    if (firstAttemptAt === null) return at >= expiresAt;
    const end = at + this.timeoutMs;
    return end >= Math.min(expiresAt, firstAttemptAt + PROVIDER_WINDOW_MS);
  }

  private async pauseForProvider(
    request: ApprovalRequestMetadata,
    notification: ApprovalNotification,
  ): Promise<boolean> {
    const now = this.time();
    const retryAt = Math.max(this.providerRetryAt, this.dailyQuotaRetryAt);
    if (now >= retryAt) return false;
    if (now >= request.expiresAt) {
      await this.options.service.expire(request.id, request.expiresAt);
    } else {
      const { firstAttemptAt, attempts } = notification;
      const start = firstAttemptAt === null && attempts > 0 ? retryAt : now;
      if (this.retryWindowEnded(firstAttemptAt, request.expiresAt, start))
        await this.attention(notification, 'retry-window-ended');
    }
    return true;
  }

  private async deliver(initial: ApprovalRequestMetadata): Promise<void> {
    const { repository, service, checkpoints, email } = this.options;
    if (this.time() >= initial.expiresAt) {
      await service.expire(initial.id, initial.expiresAt);
      return;
    }
    if (initial.state === 'awaiting_suspension') {
      await service.activate(initial.id);
      if (this.time() < this.dailyQuotaRetryAt) return;
    }
    const previous = await repository.notification(initial.id);
    if (!previous || ['accepted', 'attention_required', 'closed', 'blocked'].includes(previous.state)) return;
    const now = this.time();
    if (previous.state === 'sending' && (previous.claimExpiresAt ?? 0) > now) return;
    if (previous.state === 'retry_due' && (previous.nextAttemptAt ?? 0) > now) return;
    if (await this.pauseForProvider(initial, previous)) return;
    const request = await repository.get(initial.id);
    if (!request || request.state !== 'pending') return;
    // A queued row cannot rely on the activation's earlier checkpoint read.
    if ((await checkpoints.read({ ...request, approvalId: request.id })) !== 'suspended') {
      await this.attention(previous, 'checkpoint-unavailable');
      return;
    }
    if (this.time() >= request.expiresAt) {
      await service.expire(request.id, request.expiresAt);
      return;
    }
    let links: Awaited<ReturnType<ApprovalService['links']>>;
    try {
      links = await service.links(request.id);
    } catch (error) {
      // A failed storage read leaves the row eligible for the next reconciliation pass.
      if (!(error instanceof ApprovalLinksUnavailable)) throw error;
      if (this.time() >= request.expiresAt) await service.expire(request.id, request.expiresAt);
      else await this.attention(previous, 'payload-unavailable');
      return;
    }
    let payload: ApprovalEmailPayload;
    try {
      const content = await recoveryIO('read', () =>
        (this.options.render ?? renderApprovalEmail)({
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
        }),
      );
      payload = {
        from: previous.frozenInputs?.sender ?? this.options.sender,
        to: request.proposal.reviewerEmail,
        subject: request.proposal.title,
        html: content.html,
        text: content.text,
      };
    } catch (error) {
      if (error instanceof RecoveryIOError) throw error;
      if (this.time() >= request.expiresAt) await service.expire(request.id, request.expiresAt);
      else await this.attention(previous, 'payload-unavailable');
      return;
    }
    const fingerprint = 'approval-email-v1:' + digest(payload);
    if (
      (previous.payloadFingerprint && previous.payloadFingerprint !== fingerprint) ||
      (previous.providerIdentity && previous.providerIdentity !== email.identity)
    ) {
      await this.attention(previous, 'payload-or-provider-changed');
      return;
    }

    // Serialize only the start of each attempt. A claim never waits for a rate slot or an earlier response.
    const ready = this.sendSlot;
    let release!: () => void;
    this.sendSlot = new Promise(resolve => {
      release = resolve;
    });
    let sending: Promise<void> | undefined;
    try {
      await ready;
      const pacing = this.options.pacing ?? sendPacing;
      let remaining = this.nextSendAt - pacing.now();
      while (remaining > 0) {
        await pacing.wait(Math.ceil(remaining));
        remaining = this.nextSendAt - pacing.now();
      }
      if (await this.pauseForProvider(request, previous)) return;
      const claimed = await this.claim(request, previous, fingerprint);
      if (claimed) sending = this.send(request, claimed.claim, claimed.previous, payload);
    } finally {
      release();
    }
    await sending;
  }

  private async claim(request: ApprovalRequest, previous: ApprovalNotification, fingerprint: string) {
    const { repository, checkpoints, email } = this.options;
    // Rendering and pacing can consume time. Recheck the native checkpoint and deadline before claiming.
    if ((await checkpoints.read({ ...request, approvalId: request.id })) !== 'suspended') {
      await this.attention(previous, 'checkpoint-unavailable');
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
        row.state !== previous.state ||
        row.frozenInputs?.sender !== previous.frozenInputs?.sender ||
        row.payloadFingerprint !== previous.payloadFingerprint ||
        row.providerIdentity !== previous.providerIdentity ||
        !['queued', 'retry_due', 'sending'].includes(row.state) ||
        (row.state === 'sending' && (row.claimExpiresAt ?? 0) > at) ||
        (row.state === 'retry_due' && (row.nextAttemptAt ?? 0) > at)
      )
        return null;
      if (this.retryWindowEnded(row.firstAttemptAt, current.expiresAt, at)) {
        await ops.updateMany(
          NOTIFICATIONS,
          { approvalId: current.id, state: row.state, claimVersion: row.claimVersion },
          { state: 'attention_required', errorCategory: 'retry-window-ended' },
        );
        return { attention: 'retry-window-ended' };
      }
      this.observePause(await ops.findOne<ProviderPause>(PROVIDER_PAUSES, { providerIdentity: email.identity }));
      if (this.time() < Math.max(this.providerRetryAt, this.dailyQuotaRetryAt)) return null;
      const firstAttemptAt = row.firstAttemptAt ?? at;
      const cutoff = Math.min(current.expiresAt, firstAttemptAt + PROVIDER_WINDOW_MS);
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
      return { claim, previous: row };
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
    return claimed;
  }

  private async restoreUnsentClaim(
    claim: ApprovalNotification,
    previous: ApprovalNotification,
    retry?: { at: number; expiresAt: number },
  ) {
    // The provider never received this attempt. Restore its prior attempt data while preserving the claim fence.
    const windowEnded = retry && this.retryWindowEnded(previous.firstAttemptAt, retry.expiresAt, retry.at);
    const category = windowEnded ? 'retry-window-ended' : 'rate-limit';
    const changed = await this.options.repository.transaction(ops =>
      ops.updateMany(
        NOTIFICATIONS,
        { approvalId: claim.approvalId, state: 'sending', claimVersion: claim.claimVersion },
        {
          ...previous,
          claimVersion: claim.claimVersion,
          ...(retry && {
            state: windowEnded ? 'attention_required' : 'retry_due',
            claimExpiresAt: null,
            nextAttemptAt: windowEnded ? null : retry.at,
            errorCategory: category,
          }),
        },
      ),
    );
    if (changed === 1 && retry)
      this.emit(claim.approvalId, windowEnded ? 'attention-required' : 'retry-scheduled', category);
  }

  private async send(
    request: ApprovalRequest,
    claim: ApprovalNotification,
    previous: ApprovalNotification,
    payload: ApprovalEmailPayload,
  ) {
    const attemptAt = this.time();
    if (attemptAt < this.dailyQuotaRetryAt) return this.restoreUnsentClaim(claim, previous);
    const retryAt = this.providerRetryAt;
    if (attemptAt < retryAt)
      return this.restoreUnsentClaim(claim, previous, { at: retryAt, expiresAt: request.expiresAt });
    // The lease already ends at or before the approval and provider cutoffs.
    const attemptTimeout = Math.min(this.timeoutMs, claim.claimExpiresAt! - attemptAt - 1);
    if (attemptTimeout <= 0) return this.restoreUnsentClaim(claim, previous);
    const abort = new AbortController();
    this.nextSendAt = (this.options.pacing ?? sendPacing).now() + SEND_INTERVAL_MS;
    let cancelTimeout: (() => void) | undefined;
    let outcome: EmailSendResult;
    try {
      const deadline = new Promise<EmailSendResult>(resolve => {
        cancelTimeout = (this.options.scheduleTimeout ?? scheduleTimeout)(() => {
          abort.abort();
          resolve({ status: 'retry', category: 'transport-ambiguous' });
        }, attemptTimeout);
      });
      const sending = (async (): Promise<EmailSendResult> => {
        try {
          return await this.options.email.send(payload, { idempotencyKey: claim.providerKey!, signal: abort.signal });
        } catch {
          return { status: 'retry', category: 'transport-ambiguous' };
        }
      })();
      this.emit(request.id, 'send-started', undefined, attemptAt);
      outcome = await Promise.race([sending, deadline]);
    } finally {
      cancelTimeout?.();
    }
    const outcomeAt = this.time();
    if (outcome.status === 'retry' && outcome.category === 'daily-quota') {
      // Pause subsequent claims even if the rejected approval cannot be retried.
      this.dailyQuotaRetryAt = Math.max(
        this.dailyQuotaRetryAt,
        nextUtcMidnight(attemptAt),
        outcomeAt + (outcome.retryAfterMs ?? 0),
      );
    }
    if (outcome.status === 'retry' && outcome.category === 'rate-limit' && outcome.retryAfterMs !== undefined)
      this.providerRetryAt = Math.max(this.providerRetryAt, outcomeAt + outcome.retryAfterMs);
    const pause =
      outcome.status === 'retry' &&
      (outcome.category === 'daily-quota' || (outcome.category === 'rate-limit' && outcome.retryAfterMs !== undefined))
        ? { rateLimitRetryAt: this.providerRetryAt, dailyQuotaRetryAt: this.dailyQuotaRetryAt }
        : undefined;
    await this.finish(request, claim, outcome, attemptAt, outcomeAt, previous.firstAttemptAt, pause);
  }

  private async finish(
    request: ApprovalRequest,
    claim: ApprovalNotification,
    outcome: EmailSendResult,
    attemptAt: number,
    outcomeAt: number,
    previousFirstAttemptAt: number | null,
    pause?: Pick<ProviderPause, 'rateLimitRetryAt' | 'dailyQuotaRetryAt'>,
  ): Promise<void> {
    const event = await this.options.repository.transaction(async ops => {
      if (pause) {
        const providerIdentity = this.options.email.identity;
        await ops.upsertOne<ProviderPause>(PROVIDER_PAUSES, ['providerIdentity'], { providerIdentity });
        await ops.updateAtomic<ProviderPause>(PROVIDER_PAUSES, { providerIdentity }, current => ({
          rateLimitRetryAt: Math.max(current.rateLimitRetryAt, pause.rateLimitRetryAt),
          dailyQuotaRetryAt: Math.max(current.dailyQuotaRetryAt, pause.dailyQuotaRetryAt),
        }));
      }
      const row = await ops.findOne<ApprovalNotification>(NOTIFICATIONS, { approvalId: request.id });
      const current = await ops.findOne<ApprovalRequest>(REQUESTS, { id: request.id });
      if (!row || !current || row.claimVersion !== claim.claimVersion) return null;
      const now = this.time();
      // A decision closing the notification wins; acceptance is still durable delivery evidence.
      if (outcome.status === 'accepted') {
        const expired = current.state === 'pending' && now >= current.expiresAt;
        const canAccept =
          current.state === 'pending' && (row.state === 'sending' || row.state === 'attention_required');
        if (expired) await ops.updateMany(REQUESTS, { id: current.id, state: 'pending' }, { state: 'expired' });
        await ops.updateMany(
          NOTIFICATIONS,
          { approvalId: request.id, claimVersion: claim.claimVersion },
          {
            acceptedId: outcome.id,
            state: expired ? 'closed' : canAccept ? 'accepted' : row.state,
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
      const backoff = Math.min(60_000, 1_000 * 2 ** Math.min(claim.attempts - 1, 6));
      let next = now + backoff;
      if (outcome.category === 'daily-quota') {
        const resetAt = nextUtcMidnight(attemptAt);
        // A response crossing midnight may report the quota from before the reset.
        const wait = outcome.retryAfterMs ?? (outcomeAt >= resetAt ? backoff : 0);
        next = Math.max(now, resetAt, outcomeAt + wait);
      } else if (outcome.category === 'rate-limit' && outcome.retryAfterMs !== undefined) {
        next = Math.max(next, outcomeAt + outcome.retryAfterMs);
      }
      // A 429 rules out acceptance of this attempt. Earlier uncertain sends still bound the replay window.
      const firstAttemptAt =
        outcome.category === 'daily-quota' || outcome.category === 'rate-limit'
          ? previousFirstAttemptAt
          : claim.firstAttemptAt;
      const retry = outcome.status === 'retry' && !this.retryWindowEnded(firstAttemptAt, current.expiresAt, next);
      const category = outcome.status === 'retry' && !retry ? 'retry-window-ended' : outcome.category;
      const changed = await ops.updateMany(
        NOTIFICATIONS,
        { approvalId: request.id, claimVersion: claim.claimVersion, state: 'sending' },
        {
          state: retry ? 'retry_due' : 'attention_required',
          firstAttemptAt,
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

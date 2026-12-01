import { emitApprovalEvent, type ApprovalEvent } from './events.ts';
import { randomBytes, randomUUID } from 'node:crypto';
import type { ApprovalCheckpoints } from './approval-checkpoints.ts';
import type { ApprovalForms } from './forms.ts';
import {
  approvalEvidenceSchema,
  canonicalJson,
  correlationSchema,
  digest,
  parseProposal,
  reviewerIdSchema,
  type ApprovalCorrelation,
  type ApprovalProposal,
} from './policy.ts';
import {
  ApprovalRepository,
  DISPATCHES,
  NOTIFICATIONS,
  REQUESTS,
  OUTCOMES,
  type ApprovalOutcome,
  type ApprovalRequest,
  type Resolution,
} from './repository.ts';
import { actionSchema, ApprovalTokens, tokenIdHash, type ActionClaims, type ApprovalAction } from './tokens.ts';

/** Route-selected request and action plus the original bearer credential. */
export interface LinkInput {
  /** Approval ID from the route. Must match the signed claim. */
  requestId: string;
  /** Selected route action. Cannot be swapped between tokens. */
  action: ApprovalAction;
  /** Signed bearer credential. Never log or expose beyond the intended reviewer link. */
  token: string;
}
/** Resolves the stable reviewer ID of a trusted active session. Unauthenticated sessions return null. */
export type ReviewerIdentityResolver = (request: Request) => string | null | Promise<string | null>;

/** Plain-text action accepted only by the trusted local operator boundary. */
export type OperatorAction = 'approve' | 'cancel';
export type OperatorResult =
  | { status: 'recorded'; action: OperatorAction }
  | { status: 'rejected'; category: 'invalid-action' | 'ineligible' | 'checkpoint-incompatible' };

/** Trusted local composition identifies checkpoints whose protected operation is always simulated. */
export type SimulatedApprovalProfile = Pick<ApprovalCorrelation, 'workflowId' | 'stepId'>;
/**
 * Link eligibility or durable decision outcome.
 * @property status Recorded means the decision and resume work committed. Resolved reports an earlier winner.
 * @property request Intact pending request, available only while the link is eligible.
 * @property decision Durable winning resolution, independent of native workflow completion.
 */
export type LinkResult =
  | { status: 'invalid' | 'forbidden' | 'expired' | 'revoked' }
  | { status: 'pending'; request: ApprovalRequest; reviewerBinding?: string }
  | { status: 'resolved' | 'recorded'; decision: Resolution };

/** The stored approval or its signing configuration cannot provide usable links. */
export class ApprovalLinksUnavailable extends Error {
  constructor() {
    super('Approval links unavailable');
  }
}

/** A completed lookup found no compatible recorded decision for the dispatch. */
export class ApprovalDecisionIncompatible extends Error {}

/** Stages immutable proposals, verifies links and atomically records one decision with resume work. */
export class ApprovalService {
  private readonly repository: ApprovalRepository;
  private readonly checkpoints: ApprovalCheckpoints;
  private readonly tokens: ApprovalTokens;
  private readonly forms?: ApprovalForms;
  private readonly resolveReviewerIdentity?: ReviewerIdentityResolver;
  private readonly now: () => number;
  private readonly log?: (event: ApprovalEvent) => void;
  private readonly simulatedProfiles: readonly SimulatedApprovalProfile[];

  /**
   * @param options Dependencies sharing the same durable approval and workflow persistence.
   * @param options.repository Transactional approval tables.
   * @param options.checkpoints Reader for the registered workflows' durable suspension evidence.
   * @param options.tokens Signer configured with a stable secret and public HTTPS origin.
   * @param options.forms Verifier for the short-lived HTTP confirmation proof.
   * @param options.resolveReviewerIdentity Optional host adapter for trusted request sessions.
   * @param options.now Clock returning nonnegative epoch milliseconds. Defaults to Date.now.
   * @param options.simulatedProfiles Local checkpoint registrations, never derived from a request or generated proposal.
   */
  constructor(options: {
    repository: ApprovalRepository;
    checkpoints: ApprovalCheckpoints;
    tokens: ApprovalTokens;
    forms?: ApprovalForms;
    resolveReviewerIdentity?: ReviewerIdentityResolver;
    now?: () => number;
    simulatedProfiles?: readonly SimulatedApprovalProfile[];
    log?: (event: ApprovalEvent) => void;
  }) {
    this.log = options.log;
    this.repository = options.repository;
    this.checkpoints = options.checkpoints;
    this.tokens = options.tokens;
    this.forms = options.forms;
    this.resolveReviewerIdentity = options.resolveReviewerIdentity;
    this.now = options.now ?? Date.now;
    this.simulatedProfiles = (options.simulatedProfiles ?? []).map(profile => ({ ...profile }));
  }

  private isSimulated(binding: ApprovalCorrelation): boolean {
    return this.simulatedProfiles.some(
      profile => profile.workflowId === binding.workflowId && profile.stepId === binding.stepId,
    );
  }

  private time(): number {
    const now = this.now();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('Invalid approval clock');
    return now;
  }

  /**
   * Stages one immutable proposal per checkpoint, preserving its original expiry on retries.
   * @param correlation Exact workflow, run and plain top-level approval step identifiers.
   * @param input Proposal to validate and freeze. Changed content at the same checkpoint is rejected.
   */
  async stage(correlation: ApprovalCorrelation, input: unknown): Promise<ApprovalRequest> {
    return this.stageValidated(correlation, parseProposal(input));
  }

  /** Stages the proposal already validated by the approval step's input schema. */
  async stageValidated(correlation: ApprovalCorrelation, input: ApprovalProposal): Promise<ApprovalRequest> {
    const binding = correlationSchema.parse(correlation);
    const proposal = structuredClone(input);
    if (proposal.policy.requireReviewerIdentity && typeof this.resolveReviewerIdentity !== 'function')
      throw new Error('Identity-required approvals need a reviewer identity resolver');
    if (proposal.policy.mode === 'one-click-demo' && !this.isSimulated(binding))
      throw new Error('One-click mode requires a trusted simulated profile');
    const proposalDigest = digest(proposal);
    const operationDigest = digest(proposal.operation);
    const { request, created } = await this.repository.transaction(async ops => {
      const existing = await ops.findOne<ApprovalRequest>(REQUESTS, binding);
      if (existing) {
        if (
          !this.intact(existing) ||
          existing.proposalDigest !== proposalDigest ||
          canonicalJson(existing.proposal) !== canonicalJson(proposal)
        ) {
          throw new Error('Approval proposal conflicts with the existing checkpoint');
        }
        return { request: existing, created: false };
      }
      const createdAt = this.time();
      const expiresAt = createdAt + proposal.policy.expiresInMs;
      if (!Number.isSafeInteger(expiresAt)) throw new Error('Invalid approval deadline');
      const nonce = randomBytes(32).toString('base64url');
      const request: ApprovalRequest = {
        ...binding,
        id: randomUUID(),
        proposal,
        proposalDigest,
        operationDigest,
        createdAt,
        expiresAt,
        state: 'awaiting_suspension',
        decidedAt: null,
        decisionSource: null,
        verifiedReviewerId: null,
        tokenVersion: 1,
        nonce,
        origin: this.tokens.origin,
        approveIdHash: tokenIdHash(this.tokens.identifier(nonce, 'approve')),
        declineIdHash: tokenIdHash(this.tokens.identifier(nonce, 'decline')),
      };
      await ops.insertOne(REQUESTS, request);
      await ops.insertOne(NOTIFICATIONS, { approvalId: request.id, state: 'blocked' });
      return { request, created: true };
    });
    if (created) this.emit(request.id, 'request-staged', { mode: request.proposal.policy.mode });
    return request;
  }

  private persistedIntegrity(request: ApprovalRequest): boolean {
    try {
      const proposal = parseProposal(request.proposal);
      // The stored proposal is also used for signing and policy decisions.
      return (
        canonicalJson(request.proposal) === canonicalJson(proposal) &&
        digest(proposal) === request.proposalDigest &&
        digest(proposal.operation) === request.operationDigest &&
        request.tokenVersion === 1 &&
        /^[A-Za-z0-9_-]{43}$/.test(request.nonce) &&
        Number.isSafeInteger(request.createdAt) &&
        Number.isSafeInteger(request.expiresAt) &&
        request.createdAt >= 0 &&
        request.expiresAt === request.createdAt + proposal.policy.expiresInMs
      );
    } catch {
      return false;
    }
  }

  private intact(request: ApprovalRequest, checkSigningConfig = true): boolean {
    return (
      this.persistedIntegrity(request) &&
      (request.proposal.policy.mode !== 'one-click-demo' || this.isSimulated(request)) &&
      (!checkSigningConfig ||
        (request.origin === this.tokens.origin &&
          tokenIdHash(this.tokens.identifier(request.nonce, 'approve')) === request.approveIdHash &&
          tokenIdHash(this.tokens.identifier(request.nonce, 'decline')) === request.declineIdHash))
    );
  }

  /**
   * Makes a staged request eligible only after its matching native suspension is durable.
   * @param id Approval request ID. Expiry closes notification work instead of activating it.
   */
  async activate(id: string): Promise<boolean> {
    const request = await this.repository.get(id);
    if (!request || !this.intact(request)) return false;
    if (this.time() >= request.expiresAt) {
      await this.expire(id, request.expiresAt);
      return false;
    }
    // Mastra storage is independent: never put a native snapshot read inside our write transaction.
    const suspended = (await this.checkpoints.read({ ...request, approvalId: request.id })) === 'suspended';
    return this.repository.transaction(async ops => {
      const current = await ops.findOne<ApprovalRequest>(REQUESTS, { id });
      if (!current || !this.intact(current)) return false;
      if (
        current.workflowId !== request.workflowId ||
        current.runId !== request.runId ||
        current.stepId !== request.stepId ||
        current.operationDigest !== request.operationDigest
      )
        return false;
      const now = this.time();
      if (now >= current.expiresAt) {
        if (current.state === 'awaiting_suspension' || current.state === 'pending') {
          await ops.updateMany(REQUESTS, { id, state: current.state }, { state: 'expired' });
          await ops.updateMany(NOTIFICATIONS, { approvalId: id }, { state: 'closed' });
        }
        return false;
      }
      if (!suspended) return false;
      if (current.state === 'pending') return true;
      if (current.state !== 'awaiting_suspension') return false;
      const updated = await ops.updateMany(REQUESTS, { id, state: 'awaiting_suspension' }, { state: 'pending' });
      if (!updated) return false;
      const notification = await ops.updateMany(
        NOTIFICATIONS,
        { approvalId: id, state: 'blocked' },
        { state: 'queued' },
      );
      if (notification !== 1) throw new Error('Approval notification is inconsistent');
      return true;
    });
  }

  /**
   * Reconstructs both action links for an intact, pending and unexpired approval.
   * @param id Approval request ID. Unavailable requests throw without changing state.
   */
  async links(id: string): Promise<Record<ApprovalAction, string>> {
    const request = await this.repository.get(id);
    if (!request || !this.intact(request) || request.state !== 'pending' || this.time() >= request.expiresAt)
      throw new ApprovalLinksUnavailable();
    const url = (action: ApprovalAction) => this.tokens.url(this.claims(request, action));
    try {
      return { approve: url('approve'), decline: url('decline') };
    } catch {
      throw new ApprovalLinksUnavailable();
    }
  }

  private claims(request: ApprovalRequest, action: ApprovalAction): ActionClaims {
    const reviewerId = request.proposal.reviewerId;
    return {
      version: 1,
      requestId: request.id,
      action,
      workflowId: request.workflowId,
      runId: request.runId,
      stepId: request.stepId,
      operationDigest: request.operationDigest,
      policyDigest: digest(request.proposal.policy),
      expiresAt: request.expiresAt,
      tokenId: this.tokens.identifier(request.nonce, action),
      ...(reviewerId === undefined ? {} : { reviewerBinding: this.tokens.reviewerBinding(request.id, reviewerId) }),
    };
  }

  private validate(
    request: ApprovalRequest | null,
    claims: ActionClaims,
    now: number,
    reviewerId: string | null,
  ): LinkResult {
    if (
      !request ||
      !this.intact(request) ||
      canonicalJson(claims) !== canonicalJson(this.claims(request, claims.action))
    )
      return { status: 'invalid' };
    if (request.proposal.reviewerId !== (reviewerId ?? undefined)) return { status: 'forbidden' };
    // Deadline always wins on a link revisit, even after an eligible decision was recorded.
    if (now >= claims.expiresAt) return { status: 'expired' };
    if (request.state === 'revoked') return { status: 'revoked' };
    if (request.state === 'approved' || request.state === 'declined')
      return { status: 'resolved', decision: request.state };
    if (request.state === 'expired') return { status: 'expired' };
    if (request.state !== 'pending') return { status: 'invalid' };
    return {
      status: 'pending',
      request,
      ...(claims.reviewerBinding === undefined ? {} : { reviewerBinding: claims.reviewerBinding }),
    };
  }

  private verified(input: LinkInput): ActionClaims | null {
    const claims = this.tokens.verify(input.token);
    if (
      !actionSchema.safeParse(input.action).success ||
      !claims ||
      claims.requestId !== input.requestId ||
      claims.action !== input.action
    )
      return null;
    return claims;
  }

  /** Resolves a required session before consulting durable state. Null denotes a bearer link. */
  private async verifiedReviewer(claims: ActionClaims, request?: Request): Promise<string | null | undefined> {
    if (claims.reviewerBinding === undefined) return null;
    if (!request || typeof this.resolveReviewerIdentity !== 'function') return undefined;
    try {
      const reviewer = reviewerIdSchema.safeParse(await this.resolveReviewerIdentity(request));
      if (reviewer.success && this.tokens.reviewerBinding(claims.requestId, reviewer.data) === claims.reviewerBinding)
        return reviewer.data;
    } catch {
      // A failed session lookup is an access failure. Provider errors may contain private session data.
    }
    return undefined;
  }

  /**
   * Checks link eligibility without changing approval, notification or dispatch state.
   * @param input Route binding and signed bearer credential to validate.
   * @param request Raw HTTP request for resolving an identity-required link's current session.
   */
  async inspect(input: LinkInput, request?: Request): Promise<LinkResult> {
    const claims = this.verified(input);
    if (!claims) {
      this.emit(input.requestId, 'link-inspected', { category: 'invalid' });
      return { status: 'invalid' };
    }
    const reviewer = await this.verifiedReviewer(claims, request);
    const result: LinkResult =
      reviewer === undefined
        ? { status: 'forbidden' }
        : this.validate(await this.repository.get(claims.requestId), claims, this.time(), reviewer);
    this.emit(input.requestId, 'link-inspected', { category: result.status });
    return result;
  }

  /**
   * Atomically records one eligible decision and enqueues one native resume. Replays return the winner.
   * @param input Route binding and signed bearer credential. Invalid or ineligible links never enqueue work.
   * @param submission Raw POST request and short-lived form proof from the preceding GET.
   */
  async decide(input: LinkInput, submission?: { request: Request; proof: string }): Promise<LinkResult> {
    const claims = this.verified(input);
    const reviewer = claims ? await this.verifiedReviewer(claims, submission?.request) : null;
    if (reviewer === undefined || (submission && !this.forms?.verify(input, submission.proof, claims?.reviewerBinding)))
      return { status: 'forbidden' };
    if (!claims) return { status: 'invalid' };
    // The native workflow store may run schema setup. Do not initialize it inside a LibSQL write transaction.
    await this.checkpoints.workflowStore();
    const result: LinkResult = await this.repository.transaction(async ops => {
      // Lock the row for this transaction before checking the deadline. A null patch leaves it unchanged.
      const request = await ops.updateAtomic<ApprovalRequest>(REQUESTS, { id: claims.requestId }, () => null);
      const result = this.validate(request, claims, this.time(), reviewer);
      if (result.status !== 'pending') return result;
      const checkpoint = await this.checkpoints.read({ ...result.request, approvalId: claims.requestId });
      if (checkpoint === 'canceled') return { status: 'revoked' };
      if (checkpoint !== 'suspended') return { status: 'invalid' };
      const decision: Resolution = claims.action === 'approve' ? 'approved' : 'declined';
      // Integrity validation can be expensive. The final clock sample before writing determines eligibility.
      const decidedAt = Math.max(this.time(), result.request.createdAt);
      if (decidedAt >= claims.expiresAt) return { status: 'expired' };
      const updated = await ops.updateMany(
        REQUESTS,
        {
          id: claims.requestId,
          state: 'pending',
          expiresAt: claims.expiresAt,
          proposalDigest: result.request.proposalDigest,
        },
        { state: decision, decidedAt, decisionSource: 'email', verifiedReviewerId: reviewer },
      );
      if (updated !== 1) throw new Error('Approval decision conflict');
      await ops.insertOne(DISPATCHES, {
        approvalId: claims.requestId,
        workflowId: claims.workflowId,
        runId: claims.runId,
        stepId: claims.stepId,
        action: 'resume',
        state: 'queued',
        createdAt: decidedAt,
        attempts: 0,
        claimVersion: 0,
        claimExpiresAt: null,
        nextAttemptAt: null,
        errorCategory: null,
      });
      await ops.updateMany(NOTIFICATIONS, { approvalId: claims.requestId }, { state: 'closed' });
      return { status: 'recorded', decision };
    });
    this.emit(input.requestId, result.status === 'recorded' ? 'decision-recorded' : 'decision-rejected', {
      source: 'email',
      category: result.status,
      ...('decision' in result ? { decision: result.decision } : {}),
    });
    return result;
  }

  private emit(approvalId: string, event: string, fields: Partial<ApprovalEvent> = {}): void {
    if (!this.log) return;
    let at: number | undefined;
    try {
      at = this.time();
    } catch {
      // Diagnostics must not change a committed approval result.
    }
    emitApprovalEvent(this.log, { ...fields, approvalId, event, at });
  }

  /** Trusted local-only intervention. Recording never invokes a provider or native workflow operation. */
  async intervene(id: string, action: OperatorAction): Promise<OperatorResult> {
    if (action !== 'approve' && action !== 'cancel') return { status: 'rejected', category: 'invalid-action' };
    const request = await this.repository.get(id);
    const eligible = (current: ApprovalRequest | null): current is ApprovalRequest =>
      !!current &&
      this.intact(current, false) &&
      ['awaiting_suspension', 'pending', 'expired'].includes(current.state) &&
      this.time() >= current.expiresAt;
    if (!eligible(request)) return { status: 'rejected', category: 'ineligible' };
    // Native storage is independent. Revalidate immutable correlation in the write transaction.
    if ((await this.checkpoints.read({ ...request, approvalId: id })) !== 'suspended')
      return { status: 'rejected', category: 'checkpoint-incompatible' };
    const result: OperatorResult = await this.repository.transaction(async ops => {
      const current = await ops.findOne<ApprovalRequest>(REQUESTS, { id });
      if (
        !eligible(current) ||
        current.workflowId !== request.workflowId ||
        current.runId !== request.runId ||
        current.stepId !== request.stepId ||
        current.proposalDigest !== request.proposalDigest ||
        current.operationDigest !== request.operationDigest ||
        (await ops.findOne(DISPATCHES, { approvalId: id }))
      )
        return { status: 'rejected', category: 'ineligible' };
      const at = this.time();
      if (at < current.expiresAt) return { status: 'rejected', category: 'ineligible' };
      const changed = await ops.updateMany(
        REQUESTS,
        { id, state: current.state, proposalDigest: current.proposalDigest },
        {
          state: action === 'approve' ? 'approved' : 'cancel_requested',
          decidedAt: at,
          decisionSource: 'operator',
          verifiedReviewerId: null,
        },
      );
      if (changed !== 1) throw new Error('Approval intervention conflict');
      await ops.insertOne(DISPATCHES, {
        approvalId: id,
        workflowId: current.workflowId,
        runId: current.runId,
        stepId: current.stepId,
        action: action === 'approve' ? 'resume' : 'cancel',
        state: 'queued',
        createdAt: at,
        attempts: 0,
        claimVersion: 0,
        claimExpiresAt: null,
        nextAttemptAt: null,
        errorCategory: null,
      });
      await ops.updateMany(NOTIFICATIONS, { approvalId: id }, { state: 'closed' });
      return { status: 'recorded', action };
    });
    this.emit(id, result.status === 'recorded' ? 'operator-intervention-recorded' : 'operator-intervention-rejected', {
      source: 'operator',
      ...(result.status === 'recorded'
        ? { decision: action === 'approve' ? 'approved' : 'cancel_requested' }
        : { category: result.category }),
    });
    return result;
  }

  /** Validates cancellation authorization separately from approval-step resume authorization. */
  async recordedCancellation(binding: ApprovalCorrelation, reference: string): Promise<ApprovalRequest> {
    const request = await this.repository.get(reference);
    if (
      !request ||
      !this.intact(request, false) ||
      request.state !== 'cancel_requested' ||
      request.decisionSource !== 'operator' ||
      !Number.isSafeInteger(request.decidedAt) ||
      request.decidedAt! < request.expiresAt ||
      request.workflowId !== binding.workflowId ||
      request.runId !== binding.runId ||
      request.stepId !== binding.stepId
    )
      throw new ApprovalDecisionIncompatible('Approval cancellation rejected');
    return request;
  }

  private committed(
    request: ApprovalRequest | null,
    binding: ApprovalCorrelation,
  ): request is ApprovalRequest & { state: Resolution } {
    return (
      !!request &&
      this.intact(request, false) &&
      (request.state === 'approved' || request.state === 'declined') &&
      (request.decisionSource === 'email' || (request.decisionSource === 'operator' && request.state === 'approved')) &&
      Number.isSafeInteger(request.decidedAt) &&
      request.decidedAt! >= request.createdAt &&
      (request.decisionSource === 'email'
        ? request.decidedAt! < request.expiresAt && request.verifiedReviewerId === (request.proposal.reviewerId ?? null)
        : request.decidedAt! >= request.expiresAt) &&
      request.workflowId === binding.workflowId &&
      request.runId === binding.runId &&
      request.stepId === binding.stepId
    );
  }

  /** Reads an intact committed decision without requiring the old signing configuration or current link eligibility. */
  async recorded(binding: ApprovalCorrelation, reference: string): Promise<ApprovalRequest & { state: Resolution }> {
    const request = await this.repository.get(reference);
    if (!this.committed(request, binding)) throw new ApprovalDecisionIncompatible('Approval correlation rejected');
    return request;
  }

  /** Verifies native resume against the recorded decision and original immutable proposal. */
  async authorizeResume(
    binding: ApprovalCorrelation,
    reference: string,
    input: unknown,
    evidence: unknown,
  ): Promise<ApprovalRequest & { state: Resolution }> {
    return this.authorizeValidatedResume(binding, reference, parseProposal(input), evidence);
  }

  /** Checks the restored proposal already validated by the approval step's input schema. */
  async authorizeValidatedResume(
    binding: ApprovalCorrelation,
    reference: string,
    proposal: ApprovalProposal,
    evidence: unknown,
  ): Promise<ApprovalRequest & { state: Resolution }> {
    const request = await this.recorded(binding, reference);
    const restored = approvalEvidenceSchema.safeParse(evidence);
    if (
      canonicalJson(request.proposal) !== canonicalJson(proposal) ||
      !restored.success ||
      restored.data.approvalId !== reference ||
      restored.data.operationDigest !== request.operationDigest
    )
      throw new Error('Approval correlation rejected');
    return request;
  }

  /** Applies the simulated operation at a durable, approval-ID-idempotent effect boundary. */
  async simulate(binding: ApprovalCorrelation, reference: string, operationDigest: string): Promise<ApprovalOutcome> {
    return this.repository.transaction(async ops => {
      const request = await ops.findOne<ApprovalRequest>(REQUESTS, { id: reference });
      if (
        !this.committed(request, binding) ||
        request.operationDigest !== operationDigest ||
        !this.isSimulated(binding)
      )
        throw new Error('Simulated operation rejected');
      const outcome: ApprovalOutcome = {
        approvalId: reference,
        operationDigest: request.operationDigest,
        decision: request.state,
        protectedEffect: request.state === 'approved',
      };
      const existing = await ops.findOne<ApprovalOutcome>(OUTCOMES, { approvalId: reference });
      if (existing && canonicalJson(existing) !== canonicalJson(outcome))
        throw new Error('Simulated outcome conflicts');
      if (!existing) await ops.insertOne(OUTCOMES, outcome);
      return existing ?? outcome;
    });
  }

  /** Expires an unresolved request using its observed deadline, without reading its proposal. */
  async expire(id: string, expiresAt: number): Promise<void> {
    const changed = await this.repository.transaction(async ops => {
      if (this.time() < expiresAt) return false;
      const updated = await ops.updateMany(
        REQUESTS,
        { id, expiresAt, state: { in: ['awaiting_suspension', 'pending'] } },
        { state: 'expired' },
      );
      if (!updated) return false;
      await ops.updateMany(NOTIFICATIONS, { approvalId: id }, { state: 'closed' });
      return true;
    });
    if (changed) this.emit(id, 'request-closed', { category: 'expired' });
  }

  /**
   * Closes an unresolved approval and its notification eligibility without authorizing a resume.
   * @param id Approval request ID.
   * @param reason Revoke immediately or expire only at/past the stored deadline. Expiry takes precedence.
   */
  async close(id: string, reason: 'expired' | 'revoked'): Promise<boolean> {
    if (reason !== 'expired' && reason !== 'revoked') throw new Error('Invalid approval closure');
    const changed = await this.repository.transaction(async ops => {
      const request = await ops.findOne<ApprovalRequest>(REQUESTS, { id });
      // Closure relies on persisted integrity so configuration changes cannot strand a request.
      if (
        !request ||
        !this.persistedIntegrity(request) ||
        (request.state !== 'awaiting_suspension' && request.state !== 'pending')
      )
        return false;
      const expired = this.time() >= request.expiresAt;
      if (reason === 'expired' && !expired) return false;
      await ops.updateMany(REQUESTS, { id, state: request.state }, { state: expired ? 'expired' : reason });
      await ops.updateMany(NOTIFICATIONS, { approvalId: id }, { state: 'closed' });
      return expired ? 'expired' : reason;
    });
    if (changed) this.emit(id, 'request-closed', { category: changed });
    return !!changed;
  }
}

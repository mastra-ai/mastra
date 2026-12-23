import type { Mastra } from '@mastra/core/mastra';
import type { FactoryStorage } from '@mastra/core/storage';
import { ApprovalCheckpoints } from './approval-checkpoints.ts';
import { NotificationCoordinator, type NotificationEvent } from './notifications.ts';
import { ApprovalRepository } from './repository.ts';
import { ResendApprovalAdapter, type ApprovalEmailAdapter } from './resend.ts';
import { ApprovalForms } from './forms.ts';
import { ResumeCoordinator } from './dispatch.ts';
import { ApprovalService, type ReviewerIdentityResolver, type SimulatedApprovalProfile } from './service.ts';
import { ApprovalTokens } from './tokens.ts';

/** Composes notification recovery with the same storage and Mastra instance as the host. Construction is idle. */
export function createEmailApproval(options: {
  storage: FactoryStorage;
  mastra: Mastra;
  origin: string;
  signingSecret: Uint8Array;
  sender: string;
  resendApiKey?: string;
  email?: ApprovalEmailAdapter;
  resolveReviewerIdentity?: ReviewerIdentityResolver;
  now?: () => number;
  timeoutMs?: number;
  log?: (event: NotificationEvent) => void;
  simulatedProfiles?: readonly SimulatedApprovalProfile[];
}) {
  const repository = new ApprovalRepository(options.storage);
  const checkpoints = new ApprovalCheckpoints(options.mastra);
  let tokens: ApprovalTokens;
  try {
    tokens = new ApprovalTokens(options.signingSecret, options.origin);
  } catch {
    throw new Error('Invalid approval email configuration');
  }
  const forms = new ApprovalForms(options.signingSecret, tokens.origin, options.now);
  const service = new ApprovalService({
    repository,
    checkpoints,
    tokens,
    forms,
    resolveReviewerIdentity: options.resolveReviewerIdentity,
    now: options.now,
    simulatedProfiles: options.simulatedProfiles,
    log: options.log,
  });
  const email = options.email ?? new ResendApprovalAdapter({ apiKey: options.resendApiKey ?? '' });
  const coordinator = new NotificationCoordinator({ ...options, repository, checkpoints, service, email });
  const dispatch = new ResumeCoordinator({ repository, checkpoints, service, now: options.now, log: options.log });
  return { repository, checkpoints, tokens, service, coordinator, forms, dispatch };
}

/** Decodes only canonical base64url from the local environment; ApprovalTokens enforces the byte length. */
export function decodeApprovalSigningSecret(value: string): Uint8Array {
  const bytes = Buffer.from(value, 'base64url');
  if (!/^[A-Za-z0-9_-]+$/.test(value) || bytes.toString('base64url') !== value)
    throw new Error('Invalid approval email configuration');
  return bytes;
}

export { createApprovalStep } from './step.ts';
export type { ReviewerIdentityResolver } from './service.ts';

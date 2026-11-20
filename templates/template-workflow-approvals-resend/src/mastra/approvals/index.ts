import type { Mastra } from '@mastra/core/mastra';
import type { LibSQLFactoryStorage } from '@mastra/libsql';
import { ApprovalCheckpoints } from './approval-checkpoints.ts';
import { NotificationCoordinator, type NotificationEvent } from './notifications.ts';
import { ApprovalRepository } from './repository.ts';
import { ResendApprovalAdapter, type ApprovalEmailAdapter } from './resend.ts';
import { ApprovalService } from './service.ts';
import { ApprovalTokens } from './tokens.ts';

/** Composes notification recovery with the same storage and Mastra instance as the host. Construction is idle. */
export function createEmailApproval(options: {
  storage: LibSQLFactoryStorage;
  mastra: Mastra;
  origin: string;
  signingSecret: Uint8Array;
  sender: string;
  resendApiKey?: string;
  email?: ApprovalEmailAdapter;
  now?: () => number;
  timeoutMs?: number;
  log?: (event: NotificationEvent) => void;
}) {
  const repository = new ApprovalRepository(options.storage);
  const checkpoints = new ApprovalCheckpoints(options.mastra);
  let tokens: ApprovalTokens;
  try {
    tokens = new ApprovalTokens(options.signingSecret, options.origin);
  } catch {
    throw new Error('Invalid approval email configuration');
  }
  const service = new ApprovalService({ repository, checkpoints, tokens, now: options.now });
  const email = options.email ?? new ResendApprovalAdapter({ apiKey: options.resendApiKey ?? '' });
  const coordinator = new NotificationCoordinator({ ...options, repository, checkpoints, service, email });
  return { repository, checkpoints, tokens, service, coordinator };
}

/** Decodes only canonical base64url from the local environment; ApprovalTokens enforces the byte length. */
export function decodeApprovalSigningSecret(value: string): Uint8Array {
  const bytes = Buffer.from(value, 'base64url');
  if (!/^[A-Za-z0-9_-]+$/.test(value) || bytes.toString('base64url') !== value)
    throw new Error('Invalid approval email configuration');
  return bytes;
}

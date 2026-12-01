import { resolve } from 'node:path';
import { ConsoleLogger, type MastraLogger } from '@mastra/core/logger';
import type { Config, Mastra } from '@mastra/core/mastra';
import type { FactoryStorage } from '@mastra/core/storage';
import { createEmailApproval, decodeApprovalSigningSecret, type ReviewerIdentityResolver } from './approvals/index.ts';
import type { NotificationEvent } from './approvals/notifications.ts';
import type { ApprovalEmailAdapter } from './approvals/resend.ts';
import type { ApprovalService, SimulatedApprovalProfile } from './approvals/service.ts';
import { RecoveryWorker, RECOVERY_WORKER_NAME } from './recovery-worker.ts';
import { createDatabaseStorage } from './storage.ts';
import type { ProposalProvider } from './workflows/proposals.ts';
import type { UseCaseConfiguration } from './workflows/use-cases.ts';

export interface ApprovalRuntimeOptions {
  storage: FactoryStorage;
  configuration: () =>
    | {
        origin: string;
        signingSecret: Uint8Array;
        sender: string;
        resendApiKey?: string;
      }
    | undefined;
  email?: ApprovalEmailAdapter;
  resolveReviewerIdentity?: ReviewerIdentityResolver;
  now?: () => number;
  intervalMs?: number;
  logger?: MastraLogger | false;
  log?: (event: NotificationEvent) => void;
  proposalProvider?: ProposalProvider;
  useCaseConfiguration?: () => UseCaseConfiguration;
  additionalWorkflows?: (service: () => ApprovalService) => NonNullable<Config['workflows']>;
}

export function approvalRuntimeOptions(): ApprovalRuntimeOptions {
  const storage = createDatabaseStorage();
  const logger = new ConsoleLogger({ name: 'workflow-approvals', level: 'info' });

  return {
    storage,
    logger,
    log: event => logger.info('Approval lifecycle', event),
    configuration: () => {
      const {
        APPROVAL_BASE_URL: origin,
        APPROVAL_SIGNING_SECRET: signingSecret,
        RESEND_FROM: sender,
        RESEND_API_KEY: resendApiKey,
      } = process.env;
      // An unconfigured template can start for local setup.
      if (!origin && !signingSecret && !sender && !resendApiKey) return undefined;
      try {
        return {
          origin: origin ?? '',
          signingSecret: decodeApprovalSigningSecret(signingSecret ?? ''),
          sender: sender ?? '',
          resendApiKey: resendApiKey ?? '',
        };
      } catch {
        throw new Error('Invalid approval email configuration');
      }
    },
  };
}

/** Keeps provider configuration lazy so importing the entry point does not start provider work. */
export function createApprovalServices(
  options: ApprovalRuntimeOptions,
  getMastra: () => Mastra,
  simulatedProfiles: readonly SimulatedApprovalProfile[] = [],
) {
  let approvals: ReturnType<typeof createEmailApproval> | undefined;
  const configuredApprovals = () => {
    if (approvals) return approvals;
    const configuration = options.configuration();
    if (configuration) {
      approvals = createEmailApproval({
        ...configuration,
        storage: options.storage,
        mastra: getMastra(),
        email: options.email,
        resolveReviewerIdentity: options.resolveReviewerIdentity,
        now: options.now,
        log: options.log,
        simulatedProfiles,
      });
    }
    return approvals;
  };

  const getApprovals = () => {
    const current = configuredApprovals();
    if (!current) throw new Error('Approval email is not configured');
    return current;
  };

  const recoveryWorker = new RecoveryWorker(options.intervalMs ?? 1_000, async () => {
    const current = configuredApprovals();
    if (!current) return;
    await current.repository.initialize();
    const phases = await Promise.allSettled([current.dispatch.reconcile(), current.coordinator.reconcile()]);
    const failures = phases.flatMap(phase => (phase.status === 'rejected' ? [phase.reason] : []));
    if (failures.length) throw new AggregateError(failures, 'Approval reconciliation failed');
  });

  return { getApprovals, recoveryWorker };
}

/** Starts recovery before the CLI binds HTTP. Config extraction and ordinary imports stay idle. */
export async function startDevRecoveryWorker(mastra: Mastra) {
  const projectRoot = process.env.MASTRA_PROJECT_ROOT;
  if (
    process.env.MASTRA_DEV === 'true' &&
    projectRoot !== undefined &&
    process.argv[1] !== undefined &&
    resolve(process.argv[1]) === resolve(projectRoot, 'output/index.mjs')
  ) {
    await mastra.startWorkers(RECOVERY_WORKER_NAME);
  }
}

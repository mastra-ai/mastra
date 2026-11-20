import { resolve } from 'node:path';
import { ConsoleLogger, type MastraLogger } from '@mastra/core/logger';
import { Mastra } from '@mastra/core/mastra';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import { createEmailApproval, decodeApprovalSigningSecret } from './approvals/index.ts';
import type { NotificationEvent } from './approvals/notifications.ts';
import type { ApprovalEmailAdapter } from './approvals/resend.ts';
import { createApprovalRoutes } from './approvals/routes.ts';
import { RecoveryWorker, RECOVERY_WORKER_NAME } from './recovery-worker.ts';
import { createSimulationWorkflow } from './workflows/simulation.ts';

/** Shared production composition; only the provider boundary and clock differ in deterministic tests. */
export function createApprovalRuntime(options: {
  storage: LibSQLFactoryStorage;
  configuration: () =>
    | {
        origin: string;
        signingSecret: Uint8Array;
        sender: string;
        resendApiKey?: string;
      }
    | undefined;
  email?: ApprovalEmailAdapter;
  now?: () => number;
  intervalMs?: number;
  logger?: MastraLogger | false;
  log?: (event: NotificationEvent) => void;
}) {
  let approvals: ReturnType<typeof createEmailApproval> | undefined;
  const getApprovals = () => {
    if (!approvals) {
      const configuration = options.configuration();
      if (!configuration) throw new Error('Approval email is not configured');
      approvals = createEmailApproval({
        ...configuration,
        storage: options.storage,
        mastra,
        email: options.email,
        now: options.now,
        log: options.log,
      });
    }
    return approvals;
  };
  const workflow = createSimulationWorkflow(() => getApprovals().service);
  const recoveryWorker = new RecoveryWorker(options.intervalMs ?? 1_000, async () => {
    if (!approvals && !options.configuration()) return;
    const current = getApprovals();
    await current.coordinator.reconcile();
    await current.dispatch.reconcile();
  });
  const mastra = new Mastra({
    storage: options.storage.getMastraStorage(),
    logger: options.logger ?? false,
    workflows: { simulation: workflow },
    workers: [recoveryWorker],
    recovery: { workflows: 'off' },
    server: { host: '127.0.0.1', build: { apiReqLogs: false }, apiRoutes: createApprovalRoutes(getApprovals) },
  });
  return { mastra, storage: options.storage, workflow, recoveryWorker, getApprovals };
}

const storage = new LibSQLFactoryStorage({
  id: 'mastra-storage',
  url: process.env.MASTRA_STORAGE_URL || 'file:./mastra.db',
});
const logger = new ConsoleLogger({ name: 'workflow-approvals', level: 'info' });
export const mastra = createApprovalRuntime({
  storage,
  logger,
  log: event => logger.info('Approval notification lifecycle', event),
  configuration: () => {
    const config = [
      process.env.APPROVAL_BASE_URL,
      process.env.APPROVAL_SIGNING_SECRET,
      process.env.RESEND_FROM,
      process.env.RESEND_API_KEY,
    ];
    // An unconfigured template starts for local setup; importing never starts provider work.
    if (config.every(value => !value)) return undefined;
    try {
      return {
        origin: config[0] ?? '',
        signingSecret: decodeApprovalSigningSecret(config[1] ?? ''),
        sender: config[2] ?? '',
        resendApiKey: config[3] ?? '',
      };
    } catch {
      throw new Error('Invalid approval email configuration');
    }
  },
}).mastra;

// Start before the CLI server binds HTTP. Config extraction and ordinary imports stay idle.
const projectRoot = process.env.MASTRA_PROJECT_ROOT;
if (
  process.env.MASTRA_DEV === 'true' &&
  projectRoot !== undefined &&
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(projectRoot, 'output/index.mjs')
) {
  await mastra.startWorkers(RECOVERY_WORKER_NAME);
}

import { resolve } from 'node:path';
import { ConsoleLogger } from '@mastra/core/logger';
import { Mastra } from '@mastra/core/mastra';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import { RecoveryWorker, RECOVERY_WORKER_NAME } from './recovery-worker.ts';
import { createEmailApproval, decodeApprovalSigningSecret } from './approvals/index.ts';

const storage = new LibSQLFactoryStorage({
  id: 'mastra-storage',
  url: process.env.MASTRA_STORAGE_URL || 'file:./mastra.db',
});
const logger = new ConsoleLogger({ name: 'workflow-approvals', level: 'info' });
let approvals: ReturnType<typeof createEmailApproval> | undefined;
const recoveryWorker = new RecoveryWorker(1_000, async () => {
  const config = [
    process.env.APPROVAL_BASE_URL,
    process.env.APPROVAL_SIGNING_SECRET,
    process.env.RESEND_FROM,
    process.env.RESEND_API_KEY,
  ];
  // An unconfigured template still starts for local setup and credential-free workflow development.
  if (config.every(value => !value)) return;
  if (!approvals) {
    try {
      approvals = createEmailApproval({
        storage,
        mastra,
        origin: config[0] ?? '',
        signingSecret: decodeApprovalSigningSecret(config[1] ?? ''),
        sender: config[2] ?? '',
        resendApiKey: config[3] ?? '',
        log: event => logger.info('Approval notification lifecycle', event),
      });
    } catch {
      throw new Error('Invalid approval email configuration');
    }
  }
  await approvals.coordinator.reconcile();
});

export const mastra = new Mastra({
  storage: storage.getMastraStorage(),
  logger,
  workers: [recoveryWorker],
  recovery: { workflows: 'off' },
});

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

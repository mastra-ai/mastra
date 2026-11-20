import { resolve } from 'node:path';
import { ConsoleLogger } from '@mastra/core/logger';
import { Mastra } from '@mastra/core/mastra';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import { RecoveryWorker, RECOVERY_WORKER_NAME } from './recovery-worker.ts';

const storage = new LibSQLFactoryStorage({
  id: 'mastra-storage',
  url: process.env.MASTRA_STORAGE_URL || 'file:./mastra.db',
});
const recoveryWorker = new RecoveryWorker();

export const mastra = new Mastra({
  storage: storage.getMastraStorage(),
  logger: new ConsoleLogger({ name: 'workflow-approvals', level: 'info' }),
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

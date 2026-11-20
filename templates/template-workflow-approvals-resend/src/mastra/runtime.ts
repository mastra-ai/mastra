import { resolve } from 'node:path';
import { ConsoleLogger } from '@mastra/core/logger';
import { Mastra, type Config } from '@mastra/core/mastra';
import { LibSQLStore } from '@mastra/libsql';
import { RecoveryWorker, RECOVERY_WORKER_NAME } from './recovery-worker.ts';

export interface RuntimeOptions {
  storageUrl?: string;
  workflows?: Config['workflows'];
  recoveryIntervalMs?: number;
  recoveryGraceMs?: number;
  logger?: Config['logger'];
}

export function createRuntime(options: RuntimeOptions = {}) {
  const recoveryWorker = new RecoveryWorker(options.recoveryIntervalMs);
  const mastra = new Mastra({
    storage: new LibSQLStore({
      id: 'mastra-storage',
      url: options.storageUrl ?? (process.env.MASTRA_STORAGE_URL || 'file:./mastra.db'),
    }),
    workflows: options.workflows,
    logger: options.logger ?? new ConsoleLogger({ name: 'workflow-approvals', level: 'info' }),
    workers: [recoveryWorker],
    recovery: {
      workflows: 'off',
      ...(options.recoveryGraceMs === undefined ? {} : { workflowGraceMs: options.recoveryGraceMs }),
    },
  });

  return {
    mastra,
    recoveryWorker,
    start: () => mastra.startWorkers(RECOVERY_WORKER_NAME),
  };
}

/** CLI config extraction and ordinary imports must remain free of live work. */
export function isDevelopmentServerChild(): boolean {
  const projectRoot = process.env.MASTRA_PROJECT_ROOT;
  return (
    process.env.MASTRA_DEV === 'true' &&
    projectRoot !== undefined &&
    process.argv[1] !== undefined &&
    resolve(process.argv[1]) === resolve(projectRoot, 'output/index.mjs')
  );
}

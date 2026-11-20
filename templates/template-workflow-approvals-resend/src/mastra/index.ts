import { Mastra } from '@mastra/core/mastra';
import { createApprovalRoutes } from './approvals/routes.ts';
import {
  approvalRuntimeOptions,
  createApprovalServices,
  startDevRecoveryWorker,
  type ApprovalRuntimeOptions,
} from './runtime.ts';
import { createSimulationWorkflow } from './workflows/simulation.ts';

/** Shared production composition; only the provider boundary and clock differ in deterministic tests. */
export function createApprovalRuntime(options: ApprovalRuntimeOptions) {
  const { getApprovals, recoveryWorker } = createApprovalServices(options, () => mastra);
  const workflow = createSimulationWorkflow(() => getApprovals().service);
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

export const mastra = createApprovalRuntime(approvalRuntimeOptions()).mastra;

await startDevRecoveryWorker(mastra);

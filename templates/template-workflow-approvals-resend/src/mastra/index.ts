import { Mastra } from '@mastra/core/mastra';
import { createApprovalRoutes } from './approvals/routes.ts';
import {
  approvalRuntimeOptions,
  createApprovalServices,
  startDevRecoveryWorker,
  type ApprovalRuntimeOptions,
} from './runtime.ts';
import {
  createSimulationWorkflow,
  SIMULATION_WORKFLOW_ID,
  SIMULATION_APPROVAL_STEP_ID,
} from './workflows/simulation.ts';
import { OpenAIProposalProvider } from './workflows/proposals.ts';
import { createUseCaseWorkflows, useCaseConfiguration, USE_CASE_SIMULATED_PROFILES } from './workflows/use-cases.ts';

/** Shared production composition; only the provider boundary and clock differ in deterministic tests. */
export function createApprovalRuntime(options: ApprovalRuntimeOptions) {
  const { getApprovals, recoveryWorker } = createApprovalServices(options, () => mastra, [
    { workflowId: SIMULATION_WORKFLOW_ID, stepId: SIMULATION_APPROVAL_STEP_ID },
    ...USE_CASE_SIMULATED_PROFILES,
  ]);
  const workflow = createSimulationWorkflow(() => getApprovals().service);
  const useCases = createUseCaseWorkflows({
    service: () => getApprovals().service,
    provider: options.proposalProvider ?? new OpenAIProposalProvider(),
    configuration: options.useCaseConfiguration ?? useCaseConfiguration,
  });
  const mastra = new Mastra({
    storage: options.storage.getMastraStorage(),
    logger: options.logger ?? false,
    workflows: { simulation: workflow, ...useCases },
    workers: [recoveryWorker],
    recovery: { workflows: 'off' },
    server: { host: '127.0.0.1', build: { apiReqLogs: false }, apiRoutes: createApprovalRoutes(getApprovals) },
  });
  return { mastra, storage: options.storage, workflow, ...useCases, recoveryWorker, getApprovals };
}

export const mastra = createApprovalRuntime(approvalRuntimeOptions()).mastra;

await startDevRecoveryWorker(mastra);

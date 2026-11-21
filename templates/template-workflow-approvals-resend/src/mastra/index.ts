import { Mastra, type Config } from '@mastra/core/mastra';
import { createApprovalRoutes } from './approvals/routes.ts';
import {
  approvalRuntimeOptions,
  createApprovalServices,
  startDevRecoveryWorker,
  type ApprovalRuntimeOptions,
} from './runtime.ts';
import { isMastraPlatform } from './storage.ts';
import {
  createSimulationWorkflow,
  SIMULATION_WORKFLOW_ID,
  SIMULATION_APPROVAL_STEP_ID,
} from './workflows/simulation.ts';
import { OpenAIProposalProvider } from './workflows/proposals.ts';
import { createUseCaseWorkflows, useCaseConfiguration, USE_CASE_SIMULATED_PROFILES } from './workflows/use-cases.ts';

function composeApprovalRuntime(options: ApprovalRuntimeOptions, getMastra: () => Mastra) {
  const { getApprovals, recoveryWorker } = createApprovalServices(options, getMastra, [
    { workflowId: SIMULATION_WORKFLOW_ID, stepId: SIMULATION_APPROVAL_STEP_ID },
    ...USE_CASE_SIMULATED_PROFILES,
  ]);
  const workflow = createSimulationWorkflow(() => getApprovals().service);
  const useCases = createUseCaseWorkflows({
    service: () => getApprovals().service,
    provider: options.proposalProvider ?? new OpenAIProposalProvider(),
    configuration: options.useCaseConfiguration ?? useCaseConfiguration,
  });
  return {
    configuration: {
      storage: options.storage.getMastraStorage(),
      logger: options.logger ?? false,
      workflows: { simulation: workflow, ...useCases },
      workers: [recoveryWorker],
      recovery: { workflows: 'off' },
    } satisfies Config,
    storage: options.storage,
    workflow,
    ...useCases,
    recoveryWorker,
    getApprovals,
  };
}

function approvalServerConfig(getApprovals: ReturnType<typeof composeApprovalRuntime>['getApprovals']) {
  return {
    host: isMastraPlatform() ? '0.0.0.0' : '127.0.0.1',
    build: { apiReqLogs: false },
    apiRoutes: createApprovalRoutes(getApprovals),
  };
}

/** Use the production composition with injectable boundaries for deterministic tests. */
export function createApprovalRuntime(options: ApprovalRuntimeOptions) {
  const { configuration, ...runtime } = composeApprovalRuntime(options, () => instance);
  const instance = new Mastra({ ...configuration, server: approvalServerConfig(runtime.getApprovals) });
  return { mastra: instance, ...runtime };
}

const runtime = composeApprovalRuntime(approvalRuntimeOptions(), () => mastra);
export const mastra = new Mastra({
  ...runtime.configuration,
  server: approvalServerConfig(runtime.getApprovals),
});

await startDevRecoveryWorker(mastra);

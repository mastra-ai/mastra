import { Mastra } from '@mastra/core';
import { agents } from './agents/index.ts';
import { createReleaseObservability } from './core/observability.ts';
import { releasePolicyScorer } from './scorers/support-policy-scorer.ts';
import { createDemoServer } from './server/demo-server.ts';
import { createDatabaseStorage } from './core/storage.ts';
import { supportWorkflow, supportWorkflowStable, supportWorkflowBeta } from './workflows/support-workflow.ts';

export const mastra = new Mastra({
  agents,
  workflows: { supportWorkflow, supportWorkflowStable, supportWorkflowBeta },
  storage: createDatabaseStorage(),
  observability: createReleaseObservability(),
  scorers: { releasePolicyScorer },
  ...createDemoServer(),
});

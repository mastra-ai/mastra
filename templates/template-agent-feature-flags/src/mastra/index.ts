import { Mastra } from '@mastra/core';
import { studioChats } from '../configs/studio-chats.ts';
import { agents } from './agents/index.ts';
import { createReleaseObservability } from './core/observability.ts';
import { releasePolicyScorer } from './scorers/support-policy-scorer.ts';
import { createServer } from './server/server.ts';
import { createDatabaseStorage } from './core/storage.ts';
import { supportWorkflow, supportWorkflowStable, supportWorkflowBeta } from './workflows/support-workflow.ts';

export const mastra = new Mastra({
  agents,
  workflows: { supportWorkflow, supportWorkflowStable, supportWorkflowBeta },
  storage: createDatabaseStorage(),
  observability: createReleaseObservability(),
  scorers: { releasePolicyScorer },
  ...createServer({ registeredAgents: agents, studioChats }),
});

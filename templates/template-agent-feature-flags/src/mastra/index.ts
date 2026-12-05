import { Mastra } from '@mastra/core';
import { routeSupportInStudio } from '../configs/support-routing.ts';
import { supportSettings } from '../configs/support.ts';
import { createAgentRouterAgent } from './agents/agent-router.ts';
import { supportAgent } from './agents/support-agent.ts';
import { supportAgentV2 } from './agents/support-agent-v2.ts';
import { createReleaseObservability } from './core/observability.ts';
import { releasePolicyScorer } from './scorers/support-policy-scorer.ts';
import { createDemoAccess } from './server/access.ts';
import { createDatabaseStorage } from './core/storage.ts';
import { supportWorkflow, supportWorkflowStable, supportWorkflowBeta } from './workflows/support-workflow.ts';

export const mastra = new Mastra({
  agents: { supportAgent, supportAgentV2, agentRouter: createAgentRouterAgent(supportSettings.models.stable) },
  workflows: { supportWorkflow, supportWorkflowStable, supportWorkflowBeta },
  storage: createDatabaseStorage(),
  observability: createReleaseObservability(),
  scorers: { releasePolicyScorer },
  ...createDemoAccess(process.env, routeSupportInStudio),
});

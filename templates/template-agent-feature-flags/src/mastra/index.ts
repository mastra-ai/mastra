import { Mastra } from '@mastra/core';
import { supportAgent } from './agents/support-agent.ts';
import { supportAgentV2 } from './agents/support-agent-v2.ts';
import { createDatabaseStorage } from './storage.ts';
import { createDemoAccess } from './server/access.ts';
import { supportWorkflow } from './workflows/support-workflow.ts';

export const mastra = new Mastra({
  agents: { supportAgent, supportAgentV2 },
  workflows: { supportWorkflow },
  storage: createDatabaseStorage(),
  ...createDemoAccess(),
});

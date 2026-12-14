import type { GetAgentResponse } from '@mastra/client-js';

export const AGENT_ID = 'support';
export const OTHER_AGENT_ID = 'echo';

const supportAgent: GetAgentResponse = {
  id: AGENT_ID,
  name: 'Support Bot',
  instructions: 'Be helpful.',
  tools: {},
  workflows: {},
  agents: {},
  provider: 'openai',
  modelId: 'gpt-4o-mini',
  modelVersion: 'v2',
  modelList: undefined,
  defaultOptions: {},
  defaultGenerateOptionsLegacy: {},
  defaultStreamOptionsLegacy: {},
  skills: [],
  workspaceTools: [],
  browserTools: [],
  hasBrowser: false,
  inputProcessors: [],
  outputProcessors: [],
};

/** `GET /api/agents`: the agents by registry key. */
export const twoAgents: Record<string, GetAgentResponse> = {
  [AGENT_ID]: supportAgent,
  [OTHER_AGENT_ID]: { ...supportAgent, id: OTHER_AGENT_ID, name: 'Echo Bot' },
};

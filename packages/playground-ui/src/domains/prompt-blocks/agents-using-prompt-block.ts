import type { StoredAgentResponse } from '@mastra/client-js';

/** The agents whose instructions reference the prompt block. */
export function agentsUsingPromptBlock(agents: StoredAgentResponse[], promptBlockId: string) {
  return agents.filter(
    agent =>
      Array.isArray(agent.instructions) &&
      agent.instructions.some(block => block.type === 'prompt_block_ref' && block.id === promptBlockId),
  );
}

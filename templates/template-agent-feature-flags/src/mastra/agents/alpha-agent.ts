import { Agent } from '@mastra/core/agent';

export const alphaAgent = new Agent({
  id: 'alpha-agent',
  name: 'AlphaAgent',
  instructions: 'Help alpha testers explore preview features and describe their feedback.',
  model: 'openai/gpt-5-nano',
});

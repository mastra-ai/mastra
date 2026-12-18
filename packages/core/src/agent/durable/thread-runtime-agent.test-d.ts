import { describe, it } from 'vitest';
import type { Agent } from '../agent';
import type { DurableAgentLike } from '../types';
import type { DurableAgent } from './durable-agent';

describe('Agent.__setThreadRuntimeAgent', () => {
  it('accepts a DurableAgent without a cast', () => {
    const register = (agent: Agent, durableAgent: DurableAgent) => {
      agent.__setThreadRuntimeAgent(durableAgent);
    };
    void register;
  });

  it('accepts a durable wrapper such as InngestAgent without a cast', () => {
    const register = (agent: Agent, durableWrapper: DurableAgentLike) => {
      agent.__setThreadRuntimeAgent(durableWrapper);
    };
    void register;
  });
});

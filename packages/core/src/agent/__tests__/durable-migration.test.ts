import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { ConsoleLogger } from '../../logger';
import { Mastra } from '../../mastra';
import { Agent } from '../index';
import type { AgentDurableOption, AgentStreamsConfig } from '../index';

const config = {
  id: 'migration-agent',
  name: 'Migration Agent',
  instructions: 'Help the user.',
  model: 'openai/gpt-4o',
} as const;

describe('plain Agent durable migration', () => {
  it('keeps addAgent registration resumable without enabling checkpoint recovery', async () => {
    const mastra = new Mastra();
    const agent = new Agent({ ...config, durable: true });
    mastra.addAgent(agent);

    expect(mastra.getAgentById(agent.id)).toBe(agent);
    expect(agent.hasResumableStreams()).toBe(true);
    await expect(agent.recover('existing-checkpoint')).rejects.toThrow('durable.executionEngine');
  });

  it('exports a nameable configuration type for Agent.durable', () => {
    expectTypeOf<AgentStreamsConfig>().toExtend<AgentDurableOption>();
    const durable: AgentStreamsConfig = { cache: false, cleanupTimeoutMs: 0 };
    expect(new Agent({ ...config, durable }).durable).toEqual(durable);
  });

  it.each([{ id: 'legacy-id' }, { name: 'legacy-name' }, { id: 'legacy-id', name: 'legacy-name' }])(
    'warns once about ignored JavaScript durable execution options %j',
    legacy => {
      const mastra = new Mastra();
      const warn = vi.spyOn(ConsoleLogger.prototype, 'warn');
      const durable = { cleanupTimeoutMs: 0, maxSteps: 50, ...legacy };
      try {
        const agent = new Agent({ ...config, mastra, durable });
        mastra.addAgent(agent);
        expect(warn).toHaveBeenCalledTimes(1);
        const message = warn.mock.calls[0]?.[0];
        for (const key of Object.keys(legacy)) expect(message).toContain(key);
        expect(message).not.toContain('maxSteps');
        expect(message).toContain('Set id and name on the Agent config');
        expect(message).toContain('streams');
        expect(message).toContain('durable');
        expect(agent.durable).toEqual(durable);
      } finally {
        warn.mockRestore();
      }
    },
  );

  it.each([
    undefined,
    true,
    false,
    { maxSteps: 50 },
    { cleanupTimeoutMs: 0 },
    { cache: false },
    { shouldPersistSnapshot: () => true },
  ] satisfies (AgentDurableOption | undefined)[])('does not warn for supported durable configuration %j', durable => {
    const mastra = new Mastra();
    const warn = vi.spyOn(ConsoleLogger.prototype, 'warn');
    try {
      mastra.addAgent(new Agent({ ...config, mastra, durable }));
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

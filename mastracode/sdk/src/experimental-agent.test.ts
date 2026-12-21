import type { Agent } from '@mastra/core/agent';
import type { Mastra } from '@mastra/core/mastra';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@mastra/core/agent/durable', () => ({
  isDurableAgent: (agent: { experimentalAgent?: string }) => agent.experimentalAgent === 'durable',
}));

import {
  parseExperimentalAgentEnvironment,
  resolveEventedStorageVersion,
  resolveExperimentalAgent,
  validateExperimentalAgent,
} from './experimental-agent.js';

function createAgent(selection: 'durable' | 'evented' | null, engineType: string, mastra?: Mastra): Agent {
  return {
    experimentalAgent: selection ?? undefined,
    durable: selection === 'evented' ? { executionEngine: 'evented', storageVersion: 2 } : undefined,
    getMastraInstance: () => mastra,
    getWorkflow: () => ({ engineType }),
  } as unknown as Agent;
}

function createMastra(supportsConcurrentUpdates: boolean, withWorkflowStore = true): Mastra {
  return {
    getStorage: () => ({
      stores: {
        workflows: withWorkflowStore ? { supportsConcurrentUpdates: () => supportsConcurrentUpdates } : undefined,
      },
    }),
  } as unknown as Mastra;
}

describe('experimental agent selection', () => {
  it.each([
    [{}, null],
    [{ MASTRACODE_EXPERIMENTAL_AGENT: '' }, null],
    [{ MASTRACODE_EXPERIMENTAL_AGENT: 'durable' }, 'durable'],
    [{ MASTRACODE_EXPERIMENTAL_AGENT: 'evented' }, 'evented'],
  ] as const)('parses %j as %s', (env, expected) => {
    expect(parseExperimentalAgentEnvironment(env)).toBe(expected);
  });

  it('rejects invalid environment values', () => {
    expect(() => parseExperimentalAgentEnvironment({ MASTRACODE_EXPERIMENTAL_AGENT: 'default' })).toThrow(
      'Invalid MASTRACODE_EXPERIMENTAL_AGENT value "default"',
    );
  });

  it('prefers the environment selection over settings', () => {
    expect(
      resolveExperimentalAgent({ experimentalAgent: 'durable' }, { MASTRACODE_EXPERIMENTAL_AGENT: 'evented' }),
    ).toBe('evented');
  });

  it('uses settings when the environment is unset', () => {
    expect(resolveExperimentalAgent({ experimentalAgent: 'durable' }, {})).toBe('durable');
  });

  // A host such as Factory needs evented runs so a dead worker's step is redelivered,
  // whatever the machine's env or settings pick.
  it.each([
    [{}, {}],
    [{ MASTRACODE_EXPERIMENTAL_AGENT: 'durable' }, {}],
    [{}, { experimentalAgent: 'durable' as const }],
    [{ MASTRACODE_EXPERIMENTAL_AGENT: 'not-an-engine' }, {}],
  ])('runs evented when the host asks for it (env %j, settings %j)', (env, settings) => {
    expect(resolveExperimentalAgent(settings, env, 'evented')).toBe('evented');
  });
});

describe('evented storage version', () => {
  it.each([
    [{}, 2],
    [{ MASTRACODE_EVENTED_STORAGE_VERSION: '2' }, 2],
    [{ MASTRACODE_EVENTED_STORAGE_VERSION: '1' }, 1],
  ] as const)('parses %j as %s', (env, expected) => {
    expect(resolveEventedStorageVersion(env)).toBe(expected);
  });

  it.each(['', '3', 'v2'])('rejects %j', value => {
    expect(() => resolveEventedStorageVersion({ MASTRACODE_EVENTED_STORAGE_VERSION: value })).toThrow(
      `Invalid MASTRACODE_EVENTED_STORAGE_VERSION value ${JSON.stringify(value)}`,
    );
  });
});

describe('experimental agent validation', () => {
  it('does nothing when the experiment is disabled', () => {
    const report = vi.fn();
    validateExperimentalAgent(createAgent(null, 'default'), undefined, report);
    expect(report).not.toHaveBeenCalled();
  });

  it('reports a durable agent using the default workflow engine', () => {
    const report = vi.fn();
    const mastra = createMastra(false);
    validateExperimentalAgent(createAgent('durable', 'default', mastra), mastra, report);
    expect(report).toHaveBeenCalledWith('Experimental agent: durable (workflow engine: default)');
  });

  it('rejects a durable agent without workflow storage', () => {
    const mastra = createMastra(false, false);
    expect(() => validateExperimentalAgent(createAgent('durable', 'default', mastra), mastra)).toThrow(
      'Experimental agent "durable" requires a configured workflow storage domain',
    );
  });

  it('reports an evented agent registered on an atomic workflow store', () => {
    const report = vi.fn();
    const mastra = createMastra(true);
    validateExperimentalAgent(createAgent('evented', 'evented', mastra), mastra, report);
    expect(report).toHaveBeenCalledWith('Experimental agent: native evented (workflow engine policy: evented)');
  });

  it('rejects an evented agent without a Mastra host', () => {
    expect(() => validateExperimentalAgent(createAgent('evented', 'default'), undefined)).toThrow(
      'requires the coding agent to be registered on a Mastra host',
    );
  });

  it('rejects an evented agent without workflow storage', () => {
    const mastra = createMastra(true, false);
    expect(() => validateExperimentalAgent(createAgent('evented', 'default', mastra), mastra)).toThrow(
      'requires a configured workflow storage domain',
    );
  });

  it('rejects an evented agent on non-atomic workflow storage', () => {
    const mastra = createMastra(false);
    expect(() => validateExperimentalAgent(createAgent('evented', 'default', mastra), mastra)).toThrow(
      'requires workflow storage with atomic concurrent updates',
    );
  });

  it('rejects a durable wrapper using the wrong workflow engine', () => {
    const mastra = createMastra(true);
    expect(() => validateExperimentalAgent(createAgent('durable', 'evented', mastra), mastra)).toThrow(
      'resolved workflow engine "evented" instead of "default"',
    );
  });
});

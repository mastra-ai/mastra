import { afterEach, describe, expect, it, vi } from 'vitest';

import { RequestContext } from '../../../request-context';
import { runHookToolCalls } from '../../run-hooks';
import { deleteRunRegistryEntry, setRunRegistryEntry } from '../run-registry';
import type { RunRegistryEntry } from '../types';
import { fireDurableFinishHooks, runHookToolCallsFromStep } from './fire-run-hooks';

describe('runHookToolCallsFromStep', () => {
  it('reports arguments the way the regular loop does', () => {
    const args = [['a', 'b'], 'raw input', 7, undefined, null, { q: 1, __mastraMetadata: {} }];

    const durable = runHookToolCallsFromStep({
      toolCalls: args.map(value => ({ toolCallId: 'c', toolName: 't', args: value })),
    });
    const regular = runHookToolCalls(
      args.map(value => ({ type: 'tool-call', payload: { toolCallId: 'c', toolName: 't', args: value } }) as any),
    );

    expect(durable.map(call => call.args)).toEqual([['a', 'b'], 'raw input', 7, {}, {}, { q: 1 }]);
    expect(durable).toEqual(regular);
  });
});

describe("the defaults' report callbacks", () => {
  afterEach(() => {
    vi.useRealTimers();
    deleteRunRegistryEntry('hanging-run', undefined);
  });

  it("don't hold up the run when one never settles", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    setRunRegistryEntry(
      'hanging-run',
      { tools: {}, model: {} as RunRegistryEntry['model'], defaultOnFinish: () => new Promise(() => {}) },
      undefined,
    );
    const logger = { error: vi.fn() };

    let settled = false;
    const firing = fireDurableFinishHooks(
      { agentId: 'agent', runId: 'hanging-run', requestContext: new RequestContext() },
      { logger: logger as any, options: { optionSources: { onFinish: 'defaults' } } },
      { finishReason: 'stop', text: 'done', accumulatedUsage: undefined, report: () => ({}) as any },
    ).then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(30_000);
    await firing;

    expect(settled).toBe(true);
    expect(logger.error).toHaveBeenCalledWith(
      '[DurableAgent:agent] Run hanging-run: the defaultOptions onFinish callback failed',
      expect.objectContaining({ error: new Error('did not settle within 30 seconds') }),
    );
  });
});

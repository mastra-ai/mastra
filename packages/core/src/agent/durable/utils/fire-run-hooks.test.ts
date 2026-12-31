import { describe, expect, it } from 'vitest';

import { runHookToolCalls } from '../../run-hooks';
import { runHookToolCallsFromStep } from './fire-run-hooks';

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

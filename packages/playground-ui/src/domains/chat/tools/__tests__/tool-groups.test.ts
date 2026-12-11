import type { MessageFactoryPart, ToolInvocationPart } from '@mastra/react/ui';
import { describe, expect, it } from 'vitest';

import { collectToolGroups } from '../tool-groups';

const call = (toolCallId: string, toolName = 'view'): ToolInvocationPart =>
  ({
    type: 'tool-invocation',
    toolInvocation: { toolName, toolCallId, state: 'result', args: {}, result: {} },
  }) as never;

const groupKeys = (parts: MessageFactoryPart[], context = {}) => {
  const { byFirstKey, memberKeys } = collectToolGroups(parts, context);
  return { firsts: [...byFirstKey.keys()], members: [...memberKeys] };
};

describe('collectToolGroups', () => {
  describe('when consecutive plain calls only draw', () => {
    it('folds three plain calls under the first one', () => {
      expect(groupKeys([call('a'), call('b'), call('c')])).toEqual({ firsts: ['a'], members: ['b', 'c'] });
    });

    it('lets a step marker sit inside the run', () => {
      expect(groupKeys([call('a'), { type: 'step-start' }, call('b'), call('c')])).toEqual({
        firsts: ['a'],
        members: ['b', 'c'],
      });
    });
  });

  describe('when a part the reader sees sits inside the run', () => {
    it('breaks the run on a signal badge', () => {
      const signal: MessageFactoryPart = {
        type: 'data-signal',
        data: { type: 'state', contents: 'paused' },
      } as never;
      expect(groupKeys([call('a'), call('b'), signal, call('c'), call('d')])).toEqual({ firsts: [], members: [] });
    });
  });

  describe('when a call waits on the reader', () => {
    it('keeps a suspended call out of the fold', () => {
      const suspended = { metadata: { suspendedTools: { b: { suspendPayload: {} } } } };
      expect(groupKeys([call('a'), call('b'), call('c'), call('d')], suspended)).toEqual({ firsts: [], members: [] });
    });

    it('keeps a question out of the fold', () => {
      expect(groupKeys([call('a'), call('b', 'ask_user'), call('c'), call('d')])).toEqual({ firsts: [], members: [] });
    });

    it('keeps an app result out of the fold', () => {
      expect(groupKeys([call('a'), call('b', 'app'), call('c'), call('d')], { mcpAppTools: { app: {} } })).toEqual({
        firsts: [],
        members: [],
      });
    });
  });

  describe('when a network approval belongs to one of several same-named calls', () => {
    it('keeps only the pending call out of the fold', () => {
      const context = {
        metadata: {
          mode: 'network',
          requireApprovalMetadata: { view: { toolCallId: 'd', toolName: 'view', args: {} } },
        },
      };
      expect(groupKeys([call('a'), call('b'), call('c'), call('d')], context)).toEqual({
        firsts: ['a'],
        members: ['b', 'c'],
      });
    });
  });

  describe('when a streamed part has no call id', () => {
    it('never folds it', () => {
      const anonymous: MessageFactoryPart = { type: 'dynamic-tool', toolName: 'view' };
      expect(groupKeys([anonymous, anonymous, anonymous])).toEqual({ firsts: [], members: [] });
    });
  });

  describe('with context signals joining the run (managed-agents chat)', () => {
    const scopes = (id: string): MessageFactoryPart => ({
      type: 'data-signal',
      data: { id, type: 'state', tagName: 'knowledge-scopes', contents: 'Your session has access to: org' },
    });
    const withSignals = (parts: MessageFactoryPart[], context = {}) => {
      const { byFirstKey, memberKeys } = collectToolGroups(parts, context, { withContextSignals: true, min: 2 });
      return { firsts: [...byFirstKey.keys()], members: [...memberKeys] };
    };

    it('folds from two calls, with signals joining a run but never counting toward it', () => {
      expect(withSignals([call('a'), call('b')])).toEqual({ firsts: ['a'], members: ['b'] });
      expect(withSignals([scopes('s1'), call('a')])).toEqual({ firsts: [], members: [] });
      expect(withSignals([call('a')])).toEqual({ firsts: [], members: [] });
    });

    it('keeps the default of three calls when no count is given, signals or not', () => {
      const { byFirstKey } = collectToolGroups([scopes('s1'), call('a'), call('b')], {}, { withContextSignals: true });
      expect([...byFirstKey.keys()]).toEqual([]);
    });

    it('folds a knowledge-scopes signal and two calls into one run, led by the signal', () => {
      expect(withSignals([scopes('s1'), call('a'), call('b')])).toEqual({ firsts: ['signal:s1'], members: ['a', 'b'] });
    });

    it('leaves the signal breaking the run where the chat does not ask for it', () => {
      expect(groupKeys([scopes('s1'), call('a'), call('b')])).toEqual({ firsts: [], members: [] });
    });

    it('never folds signals without a call among them', () => {
      expect(withSignals([scopes('s1'), scopes('s2'), scopes('s3')])).toEqual({ firsts: [], members: [] });
    });

    it('still keeps a call waiting on approval out of the fold', () => {
      const approval = {
        metadata: { requireApprovalMetadata: { view: { toolCallId: 'b', toolName: 'view', args: {} } } },
      };
      expect(withSignals([scopes('s1'), call('a'), call('b'), call('c')], approval)).toEqual({
        firsts: [],
        members: [],
      });
    });
  });
});

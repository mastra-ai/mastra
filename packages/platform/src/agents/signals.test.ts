import { describe, expect, it } from 'vitest';

import { signalActivityIn, signalRequestsIn } from './signals';

// The message shapes the Managed Agents runtime writes, mirrored from its own fixtures.
const signal = (attributes: Record<string, string>) => ({
  role: 'signal',
  content: { parts: [], metadata: { signal: { attributes } } },
});
const request = (id: string, from = 'b') =>
  signal({ requestId: id, fromAgentId: from, fromThreadId: `${from}-thread` });
const sent = (result: Record<string, string>, toolName = 'agent_signal_send') => ({
  role: 'assistant',
  content: {
    parts: [{ type: 'tool-invocation', toolInvocation: { state: 'result', toolName, result } }],
  },
});
const marker = (inReplyTo: string) => ({
  role: 'assistant',
  content: { parts: [{ type: 'data-signal-reply', data: { inReplyTo } }] },
});

describe('signalRequestsIn', () => {
  it('keeps a request open until a reply, a hand-off, or the run-end marker closes it', () => {
    expect(signalRequestsIn([request('r1')]).open).toEqual([{ id: 'r1', agentId: 'b', threadId: 'b-thread' }]);
    for (const closing of [sent({ inReplyTo: 'r1' }), sent({ handedOff: 'r1' }), marker('r1')]) {
      expect(signalRequestsIn([request('r1'), closing]).open).toEqual([]);
    }
  });

  it('counts replies and requests from threads written before the tool was renamed, and ignores other tools', () => {
    expect(signalRequestsIn([request('r1'), sent({ inReplyTo: 'r1' }, 'send_agent_signal')]).open).toEqual([]);
    expect(signalRequestsIn([request('r1'), sent({ inReplyTo: 'r1' }, 'other_tool')]).open).toEqual([
      { id: 'r1', agentId: 'b', threadId: 'b-thread' },
    ]);
  });

  it('owes a handed-off request to the agent that asked first, on its resource', () => {
    const passed = signal({
      requestId: 'r1',
      fromAgentId: 'b',
      fromThreadId: 'b-thread',
      replyToAgentId: 's',
      replyToThreadId: 's-thread',
      replyToResourceId: 's-resource',
    });
    expect(signalRequestsIn([passed]).open).toEqual([
      { id: 'r1', agentId: 's', threadId: 's-thread', resourceId: 's-resource' },
    ]);
  });

  it("carries a deployed asker's resource", () => {
    const fromDeploy = signal({
      requestId: 'r1',
      fromAgentId: 'b',
      fromThreadId: 'b-thread',
      fromResourceId: 'deploy-resource',
    });
    expect(signalRequestsIn([fromDeploy]).open).toEqual([
      { id: 'r1', agentId: 'b', threadId: 'b-thread', resourceId: 'deploy-resource' },
    ]);
  });

  it('defers a request while this agent waits on an answer to a request it sent after it', () => {
    const waiting = signalRequestsIn([request('r1'), sent({ requestId: 'mine' })]);
    expect(waiting.open).toEqual([{ id: 'r1', agentId: 'b', threadId: 'b-thread' }]);
    expect(waiting.due).toEqual([]);

    const answered = signalRequestsIn([
      request('r1'),
      sent({ requestId: 'mine' }),
      signal({ inReplyTo: 'mine', fromAgentId: 'c', fromThreadId: 'c-thread' }),
    ]);
    expect(answered.due).toEqual([{ id: 'r1', agentId: 'b', threadId: 'b-thread' }]);

    // A request that arrives after this agent asked is due at once.
    expect(signalRequestsIn([sent({ requestId: 'mine' }), request('r1')]).due).toHaveLength(1);
  });

  it('opens nothing from a reply or an empty thread', () => {
    expect(signalRequestsIn([signal({ inReplyTo: 'r1', fromAgentId: 'b' })]).open).toEqual([]);
    expect(signalRequestsIn([])).toEqual({ open: [], due: [] });
    expect(signalActivityIn([])).toEqual([]);
  });
});

describe('signalActivityIn', () => {
  it('lists signals received and sent, with the requests they open, answer, or pass on, oldest first', () => {
    const events = signalActivityIn([
      request('r1'),
      sent({ requestId: 'mine' }),
      signal({ inReplyTo: 'mine', fromAgentId: 'c', fromThreadId: 'c-thread' }),
      sent({ handedOff: 'r1' }),
      marker('r2'),
    ]);
    expect(events).toEqual([
      { kind: 'received', fromAgentId: 'b', fromThreadId: 'b-thread', requestId: 'r1' },
      { kind: 'sent', requestId: 'mine' },
      { kind: 'received', fromAgentId: 'c', fromThreadId: 'c-thread', inReplyTo: 'mine' },
      { kind: 'sent', handedOff: 'r1' },
      { kind: 'replied', inReplyTo: 'r2' },
    ]);
  });

  it('names where a handed-off request is answered, and skips tool calls that are not signals', () => {
    const events = signalActivityIn([
      signal({
        requestId: 'r1',
        fromAgentId: 'b',
        fromThreadId: 'b-thread',
        replyToAgentId: 's',
        replyToThreadId: 's-thread',
      }),
      sent({ inReplyTo: 'r1' }, 'other_tool'),
      { role: 'user', content: { parts: [{ type: 'text' }] } },
    ]);
    expect(events).toEqual([
      {
        kind: 'received',
        fromAgentId: 'b',
        fromThreadId: 'b-thread',
        requestId: 'r1',
        replyTo: { agentId: 's', threadId: 's-thread' },
      },
    ]);
  });
});

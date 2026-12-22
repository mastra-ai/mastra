import { ReadableStream } from 'node:stream/web';
import { describe, expect, it } from 'vitest';
import { MessageList } from '../../agent/message-list';
import type { MastraDBMessage } from '../../agent/message-list';
import type { ChunkType } from '../../stream/types';
import { remapReusedToolCallIds } from './remap-reused-tool-call-ids';

const priorCall = (toolCallId: string, toolName: string, state: 'call' | 'result' = 'result'): MastraDBMessage => ({
  id: 'assistant-1',
  role: 'assistant',
  createdAt: new Date(),
  content: {
    format: 2,
    parts: [
      {
        type: 'tool-invocation',
        toolInvocation:
          state === 'result'
            ? { state, toolCallId, toolName, args: {}, result: 'ok' }
            : { state, toolCallId, toolName, args: {} },
      },
    ],
  },
});

const chunk = (type: 'tool-call' | 'tool-result', toolName: string, toolCallId: string): ChunkType =>
  ({
    type,
    runId: 'run',
    from: 'AGENT',
    payload: { toolCallId, toolName, args: {}, ...(type === 'tool-result' ? { result: 'ok' } : {}) },
  }) as ChunkType;

async function idsAfterRemap(
  toolName: string,
  tools: Record<string, unknown>,
  toolCallId = 'call_0',
  priorState: 'call' | 'result' = 'result',
) {
  const list = new MessageList({ threadId: 't', resourceId: 'r' });
  list.add(priorCall(toolCallId, toolName, priorState), 'response');
  const source = ReadableStream.from([
    chunk('tool-call', toolName, toolCallId),
    chunk('tool-result', toolName, toolCallId),
  ]);
  const out: string[] = [];
  for await (const c of remapReusedToolCallIds(source, list, name => tools[name])) {
    out.push((c as Extract<ChunkType, { type: 'tool-call' }>).payload.toolCallId);
  }
  return out;
}

describe('remapReusedToolCallIds', () => {
  it('renames a reused client tool call and its result', async () => {
    const ids = await idsAfterRemap('lookup', { lookup: { execute: async () => 'ok' } });
    expect(ids[0]).toMatch(/^call_0_[0-9a-f]{8}$/);
    expect(ids[1]).toBe(ids[0]);
  });

  it('keeps a renamed long id within the 40 characters OpenAI accepts on replay', async () => {
    const longId = 'call_1_0123456789abcdef0123456789abcdef';
    const ids = await idsAfterRemap('lookup', { lookup: { execute: async () => 'ok' } }, longId);
    expect(ids[0]).toMatch(/^call_1_0123456789abcdef01234567_[0-9a-f]{8}$/);
    expect(ids[0]).toHaveLength(40);
    expect(ids[1]).toBe(ids[0]);
  });

  it('keeps the id of a call that has no result yet, as a recovered run streams it again', async () => {
    // A recovered run re-runs the step it was interrupted in; the model streams the same call
    // again, which must keep its id so whatever is keyed by it (e.g. a checkpoint) is found.
    const ids = await idsAfterRemap('lookup', { lookup: { execute: async () => 'ok' } }, 'call_0', 'call');
    expect(ids).toEqual(['call_0', 'call_0']);
  });

  it('keeps the id of a provider tool whose stream leaves out providerExecuted', async () => {
    // A provider tool without execute runs on the provider, so a result for it can arrive in a
    // later step under the original id.
    const ids = await idsAfterRemap('web_search', { web_search: { type: 'provider', id: 'openai.web_search' } });
    expect(ids).toEqual(['call_0', 'call_0']);
  });
});

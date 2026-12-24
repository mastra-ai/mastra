import { convertToModelMessages as convertToModelMessagesV6 } from '@internal/ai-v6';
import { describe, expect, it } from 'vitest';

import { buildMessagesFromChunks } from '../../../loop/workflows/agentic-execution/build-messages-from-chunks';
import { AIV6Adapter } from '../adapters/AIV6Adapter';
import { MessageList } from '../message-list';

const ids = { serverToolCallId: 'call_1', serverToolType: 'GOOGLE_SEARCH_WEB' };

function buildSearch(callSignature?: string, resultSignature?: string, namespace = 'google') {
  const metadata = (thoughtSignature?: string) => ({
    [namespace]: { ...(thoughtSignature ? { thoughtSignature } : {}), ...ids },
  });
  return buildMessagesFromChunks({
    messageId: 'msg-1',
    chunks: [
      {
        type: 'tool-call',
        payload: {
          toolCallId: 'call_1',
          toolName: 'server:GOOGLE_SEARCH_WEB',
          args: { queries: ['q'] },
          providerExecuted: true,
          providerMetadata: metadata(callSignature),
        },
      },
      {
        type: 'tool-result',
        payload: {
          toolCallId: 'call_1',
          toolName: 'server:GOOGLE_SEARCH_WEB',
          result: { ok: true },
          providerMetadata: metadata(resultSignature),
        },
      },
      { type: 'finish', payload: { finishReason: 'tool-calls', usage: {} } },
    ] as any,
  });
}

function replayedOptions(messages: any[], namespace = 'google') {
  const parts = messages.flatMap(m => (Array.isArray(m.content) ? m.content : []));
  const options = (type: string) => parts.find(p => p.type === type)?.providerOptions?.[namespace];
  return { call: options('tool-call'), result: options('tool-result') };
}

describe('Google server tool thought signatures (#34082)', () => {
  it.each([
    ['only the call is signed', 'SIG_CALL', undefined],
    ['only the result is signed', undefined, 'SIG_RESULT'],
    ['both are signed', 'SIG_CALL', 'SIG_RESULT'],
    ['neither is signed', undefined, undefined],
  ])('replays each half with its own signature when %s', async (_name, callSignature, resultSignature) => {
    const expected = {
      call: { ...ids, ...(callSignature ? { thoughtSignature: callSignature } : {}) },
      result: { ...ids, ...(resultSignature ? { thoughtSignature: resultSignature } : {}) },
    };
    const built = buildSearch(callSignature, resultSignature);
    const list = new MessageList().add('hi', 'input').add(built, 'response');

    const { call, result } = replayedOptions(await list.get.all.aiV5.llmPrompt());
    expect(call).toEqual(expected.call);
    expect(result).toEqual(expected.result);

    // The same pair must survive a trip through v6 UI messages.
    const ui = AIV6Adapter.toUIMessage(built[0]!);
    const viaV6 = replayedOptions(await convertToModelMessagesV6([ui] as any));
    expect(viaV6.call).toEqual(expected.call);
    expect(viaV6.result).toEqual(expected.result);

    const roundTripped = AIV6Adapter.fromUIMessage(ui);
    expect((roundTripped.content.parts.find(p => p.type === 'tool-invocation') as any).providerMetadata.google).toEqual(
      (built[0]!.content.parts[0] as any).providerMetadata.google,
    );
  });

  it('splits signatures stored under another provider namespace', async () => {
    const list = new MessageList().add('hi', 'input').add(buildSearch('SIG_CALL', 'SIG_RESULT', 'vertex'), 'response');
    const { call, result } = replayedOptions(await list.get.all.aiV5.llmPrompt(), 'vertex');
    expect(call.thoughtSignature).toBe('SIG_CALL');
    expect(result.thoughtSignature).toBe('SIG_RESULT');
  });
});

describe('Provider-executed tool signatures (#32431)', () => {
  const chunk = (type: string, signature?: string) => ({
    type,
    payload: {
      toolCallId: 'call_1',
      toolName: 'hosted_lookup',
      ...(type === 'tool-call' ? { args: { q: 'x' }, providerExecuted: true } : { result: { ok: true } }),
      providerMetadata: { google: { ...(signature ? { signature } : {}), shared: type } },
    },
  });

  it.each([
    ['both are signed', 'SIG_CALL'],
    ['only the result is signed', undefined],
  ])('replays each half with its own signature when %s', async (_name, callSignature) => {
    const built = buildMessagesFromChunks({
      messageId: 'msg-1',
      chunks: [
        chunk('tool-call', callSignature),
        chunk('tool-result', 'SIG_RESULT'),
        { type: 'finish', payload: { finishReason: 'tool-calls', usage: {} } },
      ] as any,
    });
    const ui = AIV6Adapter.toUIMessage(built[0]!);
    const prompts = [
      await new MessageList().add('hi', 'input').add(built, 'response').get.all.aiV5.llmPrompt(),
      await convertToModelMessagesV6([ui] as any),
      await new MessageList()
        .add('hi', 'input')
        .add(AIV6Adapter.fromUIMessage(ui), 'response')
        .get.all.aiV5.llmPrompt(),
    ];

    for (const prompt of prompts) {
      const { call, result } = replayedOptions(prompt);
      expect(call).toEqual({ ...(callSignature ? { signature: callSignature } : {}), shared: 'tool-result' });
      expect(result).toEqual({ signature: 'SIG_RESULT', shared: 'tool-result' });
    }
  });
});

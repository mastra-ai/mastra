import { createUIMessageStreamResponse as createPinnedResponse } from '@internal/ai-v7';
import type { InferUIMessageChunk as PinnedInferUIMessageChunk, UIMessage as PinnedUIMessage } from '@internal/ai-v7';
import type { Mastra } from '@mastra/core/mastra';
import { createUIMessageStreamResponse } from 'ai-v7-consumer';
import type { UIMessage } from 'ai-v7-consumer';
import { describe, expectTypeOf, it } from 'vitest';

import { handleChatStream, handleNetworkStream } from '../index';
import type {
  V5UIMessage,
  V5UIMessageStream,
  V6UIMessage,
  V6UIMessageStream,
  V7UIMessage,
  V7UIMessageStream,
} from '../public-types';

type Metadata = { trace: string };
type Data = { sample: { value: number } };
type PinnedAppMessage = PinnedUIMessage<Metadata, Data>;
type PinnedChunk = PinnedInferUIMessageChunk<PinnedAppMessage>;
declare const mastra: Mastra;
const options = { mastra, agentId: 'agent' };

// Mirrors `JSONValue` from `@ai-sdk/provider@>=4.0.16`, which `ai@>=7.0.103` uses for `providerMetadata`.
type ReadonlyJSONValue = null | string | number | boolean | ReadonlyJSONObject | readonly ReadonlyJSONValue[];
type ReadonlyJSONObject = Readonly<{ [key: string]: ReadonlyJSONValue | undefined }>;

type AppUIMessage = {
  id: string;
  role: 'user' | 'assistant' | 'system';
  parts: Array<{
    type: 'text';
    text: string;
    providerMetadata?: Record<string, ReadonlyJSONObject>;
  }>;
};

describe('v7 UIMessage compatibility', () => {
  it('preserves the pinned v7 response and typed chunks for old consumers', async () => {
    const params = { messages: [] as PinnedAppMessage[] };
    const chat = await handleChatStream({ ...options, version: 'v7', params });
    const network = await handleNetworkStream({ ...options, version: 'v7', params });

    expectTypeOf(chat).toEqualTypeOf<V7UIMessageStream<PinnedAppMessage>>();
    expectTypeOf(network).toEqualTypeOf<V7UIMessageStream<PinnedAppMessage>>();
    createPinnedResponse({ stream: chat });
    createPinnedResponse({ stream: network });
  });

  it('preserves the caller’s message type in generic v7 wrappers (#32984)', () => {
    const chat = <Message extends PinnedUIMessage>(messages: Message[]): Promise<V7UIMessageStream<Message>> =>
      handleChatStream({ ...options, version: 'v7', params: { messages } });
    const network = <Message extends PinnedUIMessage>(messages: Message[]): Promise<V7UIMessageStream<Message>> =>
      handleNetworkStream({ ...options, version: 'v7', params: { messages } });

    const messages: PinnedAppMessage[] = [];
    expectTypeOf(chat(messages)).toEqualTypeOf<Promise<V7UIMessageStream<PinnedAppMessage>>>();
    expectTypeOf(network(messages)).toEqualTypeOf<Promise<V7UIMessageStream<PinnedAppMessage>>>();
  });

  it('infers metadata and named data chunks for newer v7 inputs (#32984)', async () => {
    const params = { messages: [] as UIMessage<Metadata, Data>[] };
    const chat = await handleChatStream({
      ...options,
      version: 'v7',
      params,
      messageMetadata: ({ part, traceId }) => {
        expectTypeOf(traceId).toEqualTypeOf<string | undefined>();
        if (part.type === 'start') return { trace: traceId ?? '' };
        return undefined;
      },
    });
    const network = await handleNetworkStream({ ...options, version: 'v7', params });

    // Assert the chunk contract rather than type identity: when the consumer's `ai` matches the pinned version,
    // its own UIMessage is kept and is a distinct (but equivalent) declaration from the pinned copy.
    for (const stream of [chat, network]) {
      type Chunk = typeof stream extends ReadableStream<infer C> ? C : never;
      expectTypeOf<Chunk['type']>().toEqualTypeOf<PinnedChunk['type']>();
      expectTypeOf<Extract<Chunk, { type: 'start' }>['messageMetadata']>().toEqualTypeOf<Metadata | undefined>();
      expectTypeOf<Extract<Chunk, { type: 'data-sample' }>['data']>().toEqualTypeOf<Data['sample']>();
      createPinnedResponse({ stream });
    }
  });

  it('still rejects malformed messages and preserves v5 and v6 overloads', async () => {
    const v5 = { messages: [] as V5UIMessage[] };
    const v6 = { messages: [] as V6UIMessage[] };
    expectTypeOf(await handleChatStream({ ...options, params: v5 })).toEqualTypeOf<V5UIMessageStream>();
    expectTypeOf(await handleNetworkStream({ ...options, params: v5 })).toEqualTypeOf<V5UIMessageStream>();
    expectTypeOf(await handleChatStream({ ...options, version: 'v6', params: v6 })).toEqualTypeOf<V6UIMessageStream>();
    expectTypeOf(
      await handleNetworkStream({ ...options, version: 'v6', params: v6 }),
    ).toEqualTypeOf<V6UIMessageStream>();

    const malformed = { messages: [{ role: 'user' as const, parts: [] }] };
    // @ts-expect-error A v7 message still needs an id.
    await handleChatStream({ ...options, version: 'v7', params: malformed });
    // @ts-expect-error A v7 message still needs an id.
    await handleNetworkStream({ ...options, version: 'v7', params: malformed });
  });
  it('rejects file parts without a URL in both v7 handlers (#32984)', () => {
    const params = {
      messages: [
        { id: 'attachment', role: 'user' as const, parts: [{ type: 'file' as const, mediaType: 'image/png' }] },
      ],
    };
    // @ts-expect-error A file part needs a URL.
    handleChatStream({ ...options, version: 'v7', params });
    // @ts-expect-error A file part needs a URL.
    handleNetworkStream({ ...options, version: 'v7', params });
  });

  it('accepts messages with readonly providerMetadata', () => {
    expectTypeOf<AppUIMessage>().toExtend<V7UIMessage>();
  });

  it('accepts readonly-providerMetadata messages in handleChatStream v7', async () => {
    const messages: AppUIMessage[] = [];
    const stream = await handleChatStream({ ...options, version: 'v7', params: { messages } });
    expectTypeOf(stream).toEqualTypeOf<V7UIMessageStream<AppUIMessage>>();
  });

  it('streams ai@7.1.1 chat messages through the v7 response helper', () => {
    const respond = async (mastra: Mastra, messages: UIMessage[]) => {
      const stream = await handleChatStream({ mastra, agentId: 'agent', version: 'v7', params: { messages } });
      return createUIMessageStreamResponse({ stream });
    };

    expectTypeOf(respond).returns.toEqualTypeOf<Promise<Response>>();
  });

  it('streams ai@7.1.1 network messages through the v7 response helper', () => {
    const respond = async (mastra: Mastra, messages: UIMessage[]) => {
      const stream = await handleNetworkStream({ mastra, agentId: 'agent', version: 'v7', params: { messages } });
      return createUIMessageStreamResponse({ stream });
    };

    expectTypeOf(respond).returns.toEqualTypeOf<Promise<Response>>();
  });
});

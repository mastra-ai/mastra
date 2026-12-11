import type { Mastra } from '@mastra/core/mastra';
import { createUIMessageStreamResponse } from 'ai-v7-consumer';
import type { UIMessage } from 'ai-v7-consumer';
import { describe, expectTypeOf, it } from 'vitest';

import { handleChatStream, handleNetworkStream } from '../index';
import type { V7UIMessage } from '../public-types';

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
  it('accepts messages with readonly providerMetadata', () => {
    expectTypeOf<AppUIMessage>().toExtend<V7UIMessage>();
  });

  it('accepts readonly-providerMetadata messages in handleChatStream v7', () => {
    const messages: AppUIMessage[] = [];
    expectTypeOf(handleChatStream).toBeCallableWith({
      mastra: {} as Mastra,
      agentId: 'agent',
      version: 'v7',
      params: { messages },
    });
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

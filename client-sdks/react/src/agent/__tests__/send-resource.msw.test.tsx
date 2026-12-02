// @vitest-environment jsdom
import type { SendAgentMessageParams } from '@mastra/client-js';
import { act } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { server } from '../../test/msw-server';
import { renderHookWithProviders, TEST_BASE_URL } from '../../test/render';
import { useChat } from '../hooks';

type SubscribeBody = { resourceId?: string; threadId?: string };

describe('useChat sendMessage resource', () => {
  it('sends to the thread and resource the send names, not the ones the chat opened on', async () => {
    const subscriptions: SubscribeBody[] = [];
    const sends: SendAgentMessageParams[] = [];
    server.use(
      http.post<never, SubscribeBody>(`${TEST_BASE_URL}/api/agents/agent-1/threads/subscribe`, async ({ request }) => {
        subscriptions.push(await request.json());
        return new HttpResponse(new ReadableStream<Uint8Array>(), { headers: { 'content-type': 'text/event-stream' } });
      }),
      http.post<never, SendAgentMessageParams>(
        `${TEST_BASE_URL}/api/agents/agent-1/send-message`,
        async ({ request }) => {
          sends.push(await request.json());
          return HttpResponse.json({ accepted: true, runId: 'run-1', signal: { id: 'signal-1' } });
        },
      ),
    );
    // A draft: no thread yet, and its resource is the one a new thread would usually land on.
    const { result } = renderHookWithProviders(() =>
      useChat({ agentId: 'agent-1', resourceId: 'owner-1', enableThreadSignals: true }),
    );

    await act(async () => {
      await result.current.sendMessage({ message: 'Start here', threadId: 'thread-new', resourceId: 'factory-1' });
    });

    expect(subscriptions).toMatchObject([{ resourceId: 'factory-1', threadId: 'thread-new' }]);
    expect(sends).toMatchObject([{ resourceId: 'factory-1', threadId: 'thread-new' }]);
  });
});

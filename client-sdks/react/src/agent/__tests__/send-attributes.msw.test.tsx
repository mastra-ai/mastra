// @vitest-environment jsdom
import type { SendAgentMessageParams, SendAgentSignalParams, StreamParams } from '@mastra/client-js';
import { act } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { server } from '../../test/msw-server';
import { renderHookWithProviders, TEST_BASE_URL } from '../../test/render';
import { useChat } from '../hooks';

type OutgoingMessage = { contents: unknown; attributes?: Record<string, unknown>; metadata?: Record<string, unknown> };

const openSubscription = () =>
  http.post(`${TEST_BASE_URL}/api/agents/agent-1/threads/subscribe`, () => {
    const body = new ReadableStream<Uint8Array>();
    return new HttpResponse(body, { headers: { 'content-type': 'text/event-stream' } });
  });

const notFound = () => HttpResponse.json({ error: 'Not Found' }, { status: 404 });

/** Records legacy `/stream` request bodies and finishes each run at once. */
const recordLegacyStream = (bodies: StreamParams[]) =>
  http.post<never, StreamParams>(`${TEST_BASE_URL}/api/agents/agent-1/stream`, async ({ request }) => {
    bodies.push(await request.json());
    return new HttpResponse('data: {"type":"finish","payload":{}}\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  });

const renderChat = (enableThreadSignals = true) =>
  renderHookWithProviders(() =>
    useChat({ agentId: 'agent-1', resourceId: 'resource-1', threadId: 'thread-1', enableThreadSignals }),
  );

describe('useChat sendMessage attributes', () => {
  it('sends attributes with the user message on the send-message route', async () => {
    const requests: SendAgentMessageParams[] = [];
    server.use(
      openSubscription(),
      http.post<never, SendAgentMessageParams>(
        `${TEST_BASE_URL}/api/agents/agent-1/send-message`,
        async ({ request }) => {
          requests.push(await request.json());
          return HttpResponse.json({ accepted: true, runId: 'run-1', signal: { id: 'signal-1' } });
        },
      ),
    );
    const { result } = renderChat();

    await act(async () => {
      await result.current.sendMessage({
        message: 'When should we meet?',
        threadId: 'thread-1',
        attributes: { timeZone: 'Asia/Tokyo' },
      });
    });

    expect(requests).toHaveLength(1);
    const outgoing = requests[0]!.message as OutgoingMessage;
    expect(outgoing.attributes).toEqual({ timeZone: 'Asia/Tokyo' });
  });

  it('sends attributes beside the contents and the client message id', async () => {
    const requests: SendAgentMessageParams[] = [];
    server.use(
      openSubscription(),
      http.post<never, SendAgentMessageParams>(
        `${TEST_BASE_URL}/api/agents/agent-1/send-message`,
        async ({ request }) => {
          requests.push(await request.json());
          return HttpResponse.json({ accepted: true, runId: 'run-1', signal: { id: 'signal-1' } });
        },
      ),
    );
    const { result } = renderChat();

    await act(async () => {
      await result.current.sendMessage({
        message: 'hello',
        threadId: 'thread-1',
        metadata: { source: 'quick-action' },
        attributes: { timeZone: 'Europe/Paris' },
      });
    });

    const outgoing = requests[0]!.message as OutgoingMessage;
    expect(outgoing).toEqual({
      contents: 'hello',
      attributes: { timeZone: 'Europe/Paris' },
      metadata: { source: 'quick-action', clientMessageId: expect.stringMatching(/^client-set-/) },
    });
  });

  it('sends attributes on the signal fallback when the send-message route is unsupported', async () => {
    const signals: SendAgentSignalParams[] = [];
    server.use(
      openSubscription(),
      http.post(`${TEST_BASE_URL}/api/agents/agent-1/send-message`, notFound),
      http.post<never, SendAgentSignalParams>(`${TEST_BASE_URL}/api/agents/agent-1/signals`, async ({ request }) => {
        signals.push(await request.json());
        return HttpResponse.json({ accepted: true, runId: 'run-1', signal: { id: 'signal-1' } });
      }),
    );
    const { result } = renderChat();

    await act(async () => {
      await result.current.sendMessage({
        message: 'hello',
        threadId: 'thread-1',
        attributes: { timeZone: 'America/Chicago' },
      });
    });

    expect(signals).toHaveLength(1);
    expect(signals[0]!.signal.attributes).toEqual({ timeZone: 'America/Chicago' });
  });

  it('leaves the outgoing message without an attributes key when none are passed', async () => {
    const requests: SendAgentMessageParams[] = [];
    server.use(
      openSubscription(),
      http.post<never, SendAgentMessageParams>(
        `${TEST_BASE_URL}/api/agents/agent-1/send-message`,
        async ({ request }) => {
          requests.push(await request.json());
          return HttpResponse.json({ accepted: true, runId: 'run-1', signal: { id: 'signal-1' } });
        },
      ),
    );
    const { result } = renderChat();

    await act(async () => {
      await result.current.sendMessage({ message: 'hello', threadId: 'thread-1' });
    });

    const outgoing = requests[0]!.message as OutgoingMessage;
    expect(Object.keys(outgoing)).toEqual(['contents', 'metadata']);
  });

  it('falls back to the legacy stream route without attributes when both signal routes are unsupported', async () => {
    const legacy: StreamParams[] = [];
    server.use(
      openSubscription(),
      http.post(`${TEST_BASE_URL}/api/agents/agent-1/send-message`, notFound),
      http.post(`${TEST_BASE_URL}/api/agents/agent-1/signals`, notFound),
      recordLegacyStream(legacy),
    );
    const { result } = renderChat();

    await act(async () => {
      await result.current.sendMessage({
        message: 'hello',
        threadId: 'thread-1',
        attributes: { timeZone: 'Asia/Tokyo' },
      });
    });

    expect(legacy).toHaveLength(1);
    expect(JSON.stringify(legacy[0])).not.toContain('Asia/Tokyo');
    expect(result.current.isRunning).toBe(false);
  });

  it('uses the legacy stream route without attributes when thread signals are disabled', async () => {
    const legacy: StreamParams[] = [];
    server.use(recordLegacyStream(legacy));
    const { result } = renderChat(false);

    await act(async () => {
      await result.current.sendMessage({
        message: 'hello',
        threadId: 'thread-1',
        attributes: { timeZone: 'Asia/Tokyo' },
      });
    });

    expect(legacy).toHaveLength(1);
    expect(JSON.stringify(legacy[0])).not.toContain('Asia/Tokyo');
    expect(result.current.isRunning).toBe(false);
  });
});

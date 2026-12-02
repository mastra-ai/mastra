// @vitest-environment jsdom
import type { AbortAgentThreadParams, MastraClient, SendAgentMessageParams } from '@mastra/client-js';
import { act, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { server } from '../../test/msw-server';
import { renderHookWithProviders, TEST_BASE_URL } from '../../test/render';
import { useChat } from '../hooks';

type SubscribeBody = { resourceId?: string; threadId?: string };
type ToolApprovalBody = Parameters<ReturnType<MastraClient['getAgent']>['sendToolApproval']>[0];

const AGENT_URL = `${TEST_BASE_URL}/api/agents/agent-1`;

/** Serves one agent's thread routes and records where each request went. */
function serveAgent() {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const requests = {
    subscriptions: [] as SubscribeBody[],
    sends: [] as SendAgentMessageParams[],
    threadAborts: [] as AbortAgentThreadParams[],
    approvals: [] as ToolApprovalBody[],
    runRequests: [] as string[],
  };
  const recordRunRequest = ({ request }: { request: Request }) => {
    requests.runRequests.push(new URL(request.url).pathname);
    const ended = new ReadableStream<Uint8Array>({
      start(stream) {
        stream.close();
      },
    });
    return new HttpResponse(ended, { headers: { 'content-type': 'text/event-stream' } });
  };
  server.use(
    http.post<never, SubscribeBody>(`${AGENT_URL}/threads/subscribe`, async ({ request }) => {
      requests.subscriptions.push(await request.json());
      return new HttpResponse(
        new ReadableStream<Uint8Array>({
          start(value) {
            controller = value;
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    }),
    http.post<never, SendAgentMessageParams>(`${AGENT_URL}/send-message`, async ({ request }) => {
      requests.sends.push(await request.json());
      return HttpResponse.json({ accepted: true, runId: 'run-1', signal: { id: 'signal-1' } });
    }),
    http.post<never, AbortAgentThreadParams>(`${AGENT_URL}/threads/abort`, async ({ request }) => {
      requests.threadAborts.push(await request.json());
      return HttpResponse.json({ aborted: true });
    }),
    http.post<never, ToolApprovalBody>(`${AGENT_URL}/send-tool-approval`, async ({ request }) => {
      const body = await request.json();
      requests.approvals.push(body);
      return HttpResponse.json({ accepted: true, runId: 'run-1', toolCallId: body.toolCallId });
    }),
    http.post(`${AGENT_URL}/runs/:runId/abort`, ({ request }) => {
      requests.runRequests.push(new URL(request.url).pathname);
      return HttpResponse.json({ aborted: true });
    }),
    http.post(`${AGENT_URL}/approve-tool-call`, recordRunRequest),
    http.post(`${AGENT_URL}/decline-tool-call`, recordRunRequest),
  );
  const emit = async (chunk: unknown) => {
    await act(async () => {
      controller?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`));
    });
  };
  return { requests, emit };
}

/** A draft chat: no thread yet, and its resource is the one a new thread would usually land on. */
async function sendFromDraft() {
  const agent = serveAgent();
  const chat = renderHookWithProviders(() =>
    useChat({ agentId: 'agent-1', resourceId: 'owner-1', enableThreadSignals: true }),
  );
  await act(async () => {
    await chat.result.current.sendMessage({ message: 'Start here', threadId: 'thread-new', resourceId: 'factory-1' });
  });
  return { ...agent, ...chat };
}

describe('useChat on the thread a send names', () => {
  it('sends to the thread and resource the send names, not the ones the chat opened on', async () => {
    const { requests } = await sendFromDraft();

    expect(requests.subscriptions).toMatchObject([{ resourceId: 'factory-1', threadId: 'thread-new' }]);
    expect(requests.sends).toMatchObject([{ resourceId: 'factory-1', threadId: 'thread-new' }]);
  });

  it('stops the run on the thread the send started it on', async () => {
    const { requests, result } = await sendFromDraft();

    await act(async () => {
      await result.current.cancelRun();
    });

    expect(requests.runRequests).toEqual([]);
    expect(requests.threadAborts[0]).toEqual({
      threadId: 'thread-new',
      resourceId: 'factory-1',
      expectedRunId: 'run-1',
    });
  });

  it('keeps stopping the running thread when a send to another thread fails', async () => {
    const { requests, result } = await sendFromDraft();
    server.use(
      http.post(`${AGENT_URL}/send-message`, () => HttpResponse.json({ error: 'unavailable' }, { status: 500 })),
    );

    await act(async () => {
      await result.current
        .sendMessage({ message: 'Elsewhere', threadId: 'thread-other', resourceId: 'factory-1' })
        .catch(() => {});
    });
    await act(async () => {
      await result.current.cancelRun();
    });

    expect(requests.threadAborts).toEqual([
      { threadId: 'thread-new', resourceId: 'factory-1', expectedRunId: 'run-1' },
    ]);
  });

  it.each([
    ['approves', true],
    ['declines', false],
  ] as const)('%s a tool call on the thread the send started its run on', async (_, approved) => {
    const { requests, result, emit, unmount } = await sendFromDraft();
    try {
      await waitFor(() => expect(requests.subscriptions).toHaveLength(1));
      await emit({
        type: 'tool-call-approval',
        runId: 'run-1',
        from: 'AGENT',
        payload: { toolCallId: 'call-1', toolName: 'confirm', args: {} },
      });
      await waitFor(() => expect(result.current.isAwaitingToolApproval).toBe(true));

      await act(async () => {
        await (approved ? result.current.approveToolCall('call-1') : result.current.declineToolCall('call-1'));
      });

      expect(requests.runRequests).toEqual([]);
      expect(requests.approvals).toMatchObject([
        { threadId: 'thread-new', resourceId: 'factory-1', toolCallId: 'call-1', approved },
      ]);
    } finally {
      unmount();
    }
  });
});

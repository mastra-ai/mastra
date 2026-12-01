// @vitest-environment jsdom
import type { StreamParams } from '@mastra/client-js';
import { act, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { server } from '../../test/msw-server';
import { renderHookWithProviders, TEST_BASE_URL } from '../../test/render';
import { useChat } from '../hooks';

// Durable execution outlives the streaming request. Stop must send an explicit
// cancellation request, using the run ID rather than cancelling a newer turn.
describe.each([undefined, 'thread-1'])('useChat Stop with thread %s (COR-1489)', threadId => {
  it('bounds Stop when the cancellation endpoint never responds', async () => {
    const release = Promise.withResolvers<void>();
    let streamSignal: AbortSignal | undefined;
    let cancellationSignal: AbortSignal | undefined;
    let sending: Promise<void> | undefined;
    let cancellation: Promise<void> | undefined;
    let settled = false;
    server.use(
      http.post<never, StreamParams>(`${TEST_BASE_URL}/api/agents/agent-1/stream`, async ({ request }) => {
        streamSignal = request.signal;
        await release.promise;
        return new HttpResponse(null, { headers: { 'content-type': 'text/event-stream' } });
      }),
      http.post(
        `${TEST_BASE_URL}/api/agents/agent-1/${threadId ? 'threads/abort' : 'runs/:runId/abort'}`,
        async ({ request }) => {
          cancellationSignal = request.signal;
          await release.promise;
          return HttpResponse.json({ aborted: true });
        },
      ),
    );
    const { result } = renderHookWithProviders(() =>
      useChat({ agentId: 'agent-1', resourceId: 'resource-1', threadId }),
    );
    try {
      act(() => {
        sending = result.current.sendMessage({ message: 'Stop a slow run', threadId }).catch(() => {});
      });
      await waitFor(() => expect(streamSignal).toBeDefined());
      act(() => {
        cancellation = result.current
          .cancelRun()
          ?.catch(() => {})
          .finally(() => {
            settled = true;
          });
      });
      await waitFor(() => expect(cancellationSignal).toBeDefined());
      await waitFor(() => expect(settled).toBe(true), { timeout: 11_000 });
      expect(cancellationSignal?.aborted).toBe(true);
      expect(streamSignal?.aborted).toBe(true);
    } finally {
      release.resolve();
      await cancellation;
      await sending;
    }
  }, 13_000);

  it.each([404, 501])('falls back to transport cancellation for unsupported endpoints (%s)', async status => {
    const release = Promise.withResolvers<void>();
    let streamSignal: AbortSignal | undefined;
    let sending: Promise<void> | undefined;
    let abortAttempts = 0;
    server.use(
      http.post(`${TEST_BASE_URL}/api/agents/agent-1/stream`, async ({ request }) => {
        streamSignal = request.signal;
        await release.promise;
        return new HttpResponse(null, { headers: { 'content-type': 'text/event-stream' } });
      }),
      http.post(`${TEST_BASE_URL}/api/agents/agent-1/${threadId ? 'threads/abort' : 'runs/:runId/abort'}`, () => {
        abortAttempts++;
        return new HttpResponse(null, { status });
      }),
    );
    const { result } = renderHookWithProviders(() =>
      useChat({ agentId: 'agent-1', resourceId: 'resource-1', threadId }),
    );
    try {
      act(() => {
        sending = result.current.sendMessage({ message: 'Stop on an older server', threadId }).catch(() => {});
      });
      await waitFor(() => expect(streamSignal).toBeDefined());
      await act(async () => {
        await expect(result.current.cancelRun()).resolves.toBeUndefined();
      });
      expect(abortAttempts).toBe(1);
      expect(streamSignal?.aborted).toBe(true);
      expect(result.current.isRunning).toBe(false);
    } finally {
      release.resolve();
      await sending;
    }
  });

  it('stops after one request when the run already finished', async () => {
    let streamSignal: AbortSignal | undefined;
    let sending: Promise<void> | undefined;
    let abortAttempts = 0;
    server.use(
      http.post<never, StreamParams>(`${TEST_BASE_URL}/api/agents/agent-1/stream`, async ({ request }) => {
        streamSignal = request.signal;
        const { runId } = await request.json();
        return new HttpResponse(
          new ReadableStream<Uint8Array>({
            start(stream) {
              stream.enqueue(
                new TextEncoder().encode(`data: ${JSON.stringify({ type: 'start', runId, payload: {} })}\n\n`),
              );
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      }),
      // The run is already over, so the server answers every abort with the terminal marker.
      http.post(`${TEST_BASE_URL}/api/agents/agent-1/${threadId ? 'threads/abort' : 'runs/:runId/abort'}`, async () => {
        abortAttempts++;
        return HttpResponse.json({ aborted: false, reason: 'finished' });
      }),
    );
    const { result } = renderHookWithProviders(() =>
      useChat({ agentId: 'agent-1', resourceId: 'resource-1', threadId }),
    );
    act(() => {
      sending = result.current.sendMessage({ message: 'Stop a finished run', threadId }).catch(() => {});
    });
    await waitFor(() => expect(streamSignal).toBeDefined());
    await act(async () => {
      await result.current.cancelRun();
    });
    // A finished run is terminal: one abort request, then the loop stops instead of retrying for 10s.
    expect(abortAttempts).toBe(1);
    expect(streamSignal?.aborted).toBe(true);
    expect(result.current.isRunning).toBe(false);
    await sending;
  });

  it('keeps cancelling when the observer ends without acknowledgement', async () => {
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let sending: Promise<void> | undefined;
    let abortAttempts = 0;
    server.use(
      http.post<never, StreamParams>(`${TEST_BASE_URL}/api/agents/agent-1/stream`, async ({ request }) => {
        const { runId } = await request.json();
        return new HttpResponse(
          new ReadableStream<Uint8Array>({
            start(stream) {
              controller = stream;
              stream.enqueue(
                new TextEncoder().encode(`data: ${JSON.stringify({ type: 'start', runId, payload: {} })}\n\n`),
              );
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      }),
      http.post(`${TEST_BASE_URL}/api/agents/agent-1/${threadId ? 'threads/abort' : 'runs/:runId/abort'}`, async () => {
        abortAttempts++;
        if (abortAttempts === 1) {
          controller?.close();
          await sending;
        }
        return HttpResponse.json({ aborted: abortAttempts > 1 });
      }),
    );
    const { result } = renderHookWithProviders(() =>
      useChat({ agentId: 'agent-1', resourceId: 'resource-1', threadId }),
    );
    act(() => {
      sending = result.current.sendMessage({ message: 'Complete while stopping', threadId });
    });
    await waitFor(() => expect(controller).toBeDefined());
    await act(async () => {
      await result.current.cancelRun();
    });
    expect(abortAttempts).toBe(2);
    expect(result.current.isRunning).toBe(false);
  });

  describe('when Stop cuts off a reply that is still streaming', () => {
    function serveOpenStream() {
      let started = false;
      server.use(
        http.post<never, StreamParams>(`${TEST_BASE_URL}/api/agents/agent-1/stream`, async ({ request }) => {
          const { runId } = await request.json();
          return new HttpResponse(
            new ReadableStream<Uint8Array>({
              start(stream) {
                started = true;
                stream.enqueue(
                  new TextEncoder().encode(`data: ${JSON.stringify({ type: 'start', runId, payload: {} })}\n\n`),
                );
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          );
        }),
        http.post(`${TEST_BASE_URL}/api/agents/agent-1/${threadId ? 'threads/abort' : 'runs/:runId/abort'}`, () =>
          HttpResponse.json({ aborted: true }),
        ),
      );
      return () => started;
    }

    it('resolves the send instead of rejecting it', async () => {
      const started = serveOpenStream();
      const { result } = renderHookWithProviders(() =>
        useChat({ agentId: 'agent-1', resourceId: 'resource-1', threadId }),
      );
      let sending: Promise<void> | undefined;
      act(() => {
        sending = result.current.sendMessage({ message: 'Write a long answer', threadId });
      });
      await waitFor(() => expect(started()).toBe(true));
      await waitFor(() => expect(result.current.isRunning).toBe(true));
      await act(async () => {
        await result.current.cancelRun();
      });
      await expect(sending).resolves.toBeUndefined();
      expect(result.current.isRunning).toBe(false);
    });

    it('lets a newer send keep running when it replaces a streaming one', async () => {
      const started = serveOpenStream();
      const { result } = renderHookWithProviders(() =>
        useChat({ agentId: 'agent-1', resourceId: 'resource-1', threadId }),
      );
      let first: Promise<void> | undefined;
      act(() => {
        first = result.current.sendMessage({ message: 'First question', threadId });
      });
      await waitFor(() => expect(started()).toBe(true));

      // Hold the second reply's headers so nothing it streams can switch isRunning back on.
      const hold = Promise.withResolvers<void>();
      let secondArrived = false;
      server.use(
        http.post(`${TEST_BASE_URL}/api/agents/agent-1/stream`, async () => {
          secondArrived = true;
          await hold.promise;
          return new HttpResponse(null, { headers: { 'content-type': 'text/event-stream' } });
        }),
      );
      let second: Promise<void> | undefined;
      act(() => {
        second = result.current.sendMessage({ message: 'Second question', threadId }).catch(() => {});
      });
      try {
        await expect(first).resolves.toBeUndefined();
        await waitFor(() => expect(secondArrived).toBe(true));
        expect(result.current.isRunning).toBe(true);
      } finally {
        hold.resolve();
        await act(async () => {
          await result.current.cancelRun();
        });
        await second;
      }
    });

    it('still rejects when the caller aborts its own signal', async () => {
      const started = serveOpenStream();
      const { result } = renderHookWithProviders(() =>
        useChat({ agentId: 'agent-1', resourceId: 'resource-1', threadId }),
      );
      const caller = new AbortController();
      let sending: Promise<void> | undefined;
      act(() => {
        sending = result.current.sendMessage({ message: 'Write a long answer', threadId, signal: caller.signal });
      });
      await waitFor(() => expect(started()).toBe(true));
      caller.abort();
      await expect(sending).rejects.toMatchObject({ name: 'AbortError' });
    });
  });

  it.each([false, true])(
    'explicitly cancels the active run with delayed registration=%s',
    async delayedRegistration => {
      const registration = Promise.withResolvers<void>();
      let abortAttempts = 0;
      let runId: string | undefined;
      let cancelledRunId: string | undefined;
      let abortBody: unknown;
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
      server.use(
        http.post<never, StreamParams>(`${TEST_BASE_URL}/api/agents/agent-1/stream`, async ({ request }) => {
          runId = (await request.json()).runId;
          if (delayedRegistration) await registration.promise;
          return new HttpResponse(
            new ReadableStream<Uint8Array>({
              start(stream) {
                controller = stream;
                stream.enqueue(
                  new TextEncoder().encode(`data: ${JSON.stringify({ type: 'start', runId, payload: {} })}\n\n`),
                );
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          );
        }),
        http.post(`${TEST_BASE_URL}/api/agents/agent-1/threads/abort`, async ({ request }) => {
          abortBody = await request.json();
          abortAttempts++;
          if (delayedRegistration && abortAttempts === 1) {
            registration.resolve();
            return HttpResponse.json({ aborted: false });
          }
          if (
            typeof abortBody === 'object' &&
            abortBody &&
            'expectedRunId' in abortBody &&
            typeof abortBody.expectedRunId === 'string'
          ) {
            cancelledRunId = abortBody.expectedRunId;
          }
          return HttpResponse.json({ aborted: true });
        }),
        http.post(`${TEST_BASE_URL}/api/agents/agent-1/runs/:runId/abort`, ({ params }) => {
          abortAttempts++;
          if (delayedRegistration && abortAttempts === 1) {
            registration.resolve();
            return HttpResponse.json({ aborted: false });
          }
          if (typeof params.runId === 'string') cancelledRunId = params.runId;
          return HttpResponse.json({ aborted: true });
        }),
      );
      const { result } = renderHookWithProviders(() =>
        useChat({ agentId: 'agent-1', resourceId: 'resource-1', threadId }),
      );
      let sending: Promise<void> | undefined;
      try {
        act(() => {
          sending = result.current.sendMessage({ message: 'Run the slow tool', threadId }).catch(error => {
            if (!(error instanceof Error) || error.name !== 'AbortError') throw error;
          });
        });
        await waitFor(() => expect(runId).toBeTruthy());
        // Delayed registration intentionally leaves the HTTP response headers pending.
        await waitFor(() => expect(result.current.isRunning).toBe(true));
        await act(async () => {
          await result.current.cancelRun();
        });
        await waitFor(() => expect(cancelledRunId).toBe(runId));
        expect(abortAttempts).toBe(delayedRegistration ? 2 : 1);
        if (threadId) expect(abortBody).toEqual({ threadId, resourceId: 'resource-1', expectedRunId: runId });
        expect(result.current.isRunning).toBe(false);
      } finally {
        try {
          controller?.close();
        } catch {
          /* The cancelled HTTP reader may already be closed. */
        }
        await sending?.catch(() => {});
      }
    },
  );
});

describe('useChat Stop over thread signals', () => {
  function serveThread({ sendMessageStatus }: { sendMessageStatus?: number } = {}) {
    let subscription: ReadableStreamDefaultController<Uint8Array> | undefined;
    const requests: string[] = [];
    const hold = Promise.withResolvers<void>();
    server.use(
      http.post(
        `${TEST_BASE_URL}/api/agents/agent-1/threads/subscribe`,
        () =>
          new HttpResponse(
            new ReadableStream<Uint8Array>({
              start(stream) {
                subscription = stream;
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          ),
      ),
      http.post(`${TEST_BASE_URL}/api/agents/agent-1/send-message`, async () => {
        requests.push('send-message');
        if (sendMessageStatus) return new HttpResponse(null, { status: sendMessageStatus });
        await hold.promise;
        return HttpResponse.json({ runId: 'run-1', signal: { id: 'signal-1' } });
      }),
      http.post(`${TEST_BASE_URL}/api/agents/agent-1/signals`, async () => {
        requests.push('signals');
        await hold.promise;
        return HttpResponse.json({ accepted: true });
      }),
      http.post(`${TEST_BASE_URL}/api/agents/agent-1/threads/abort`, () => HttpResponse.json({ aborted: true })),
    );
    return {
      subscribed: () => subscription !== undefined,
      requests,
      release: () => {
        hold.resolve();
        try {
          subscription?.close();
        } catch {
          /* Stop already closed the subscription. */
        }
      },
    };
  }

  const pendingMessages = (messages: { content: { metadata?: Record<string, unknown> } }[]) =>
    messages.filter(message => message.content.metadata?.status === 'pending');

  it.each([
    { route: 'send-message', sendMessageStatus: undefined },
    { route: 'signals', sendMessageStatus: 404 },
  ])(
    'resolves the send and drops the unconfirmed message when Stop cuts off $route',
    async ({ route, sendMessageStatus }) => {
      const thread = serveThread({ sendMessageStatus });
      const { result, unmount } = renderHookWithProviders(() =>
        useChat({ agentId: 'agent-1', resourceId: 'resource-1', threadId: 'thread-1', enableThreadSignals: true }),
      );
      let sending: Promise<void> | undefined;
      try {
        await waitFor(() => expect(thread.subscribed()).toBe(true));
        act(() => {
          sending = result.current.sendMessage({ message: 'Write a long answer', threadId: 'thread-1' });
        });
        await waitFor(() => expect(thread.requests.at(-1)).toBe(route));
        expect(pendingMessages(result.current.messages)).toHaveLength(1);
        await act(async () => {
          await result.current.cancelRun();
        });
        await expect(sending).resolves.toBeUndefined();
        expect(result.current.isRunning).toBe(false);
        expect(pendingMessages(result.current.messages)).toEqual([]);
      } finally {
        thread.release();
        await sending?.catch(() => {});
        unmount();
      }
    },
  );
});

// @vitest-environment jsdom
import { act, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { server } from '../../test/msw-server';
import { renderHookWithProviders, TEST_BASE_URL } from '../../test/render';
import { useChat } from '../hooks';

// #32954: after a server restart the resumed run streams no `start` chunk, so the approval
// acknowledgement must not mark the chat idle while the resumed run is still working.
describe('useChat subscription-native tool decisions without a start frame (#32954)', () => {
  const setup = (approvalResponse: () => Response) => {
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    const approvalBodies: unknown[] = [];
    server.use(
      http.post(
        `${TEST_BASE_URL}/api/agents/agent-1/threads/subscribe`,
        () =>
          new HttpResponse(
            new ReadableStream<Uint8Array>({
              start(value) {
                controller = value;
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          ),
      ),
      http.post(`${TEST_BASE_URL}/api/agents/agent-1/send-tool-approval`, async ({ request }) => {
        approvalBodies.push(await request.json());
        return approvalResponse();
      }),
    );
    const rendered = renderHookWithProviders(() =>
      useChat({ agentId: 'agent-1', resourceId: 'resource-1', threadId: 'thread-1', enableThreadSignals: true }),
    );
    const emit = async (chunk: unknown) => {
      await act(async () => {
        controller?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`));
      });
    };
    const awaitApproval = async () => {
      await waitFor(() => expect(controller).toBeDefined());
      await emit({
        type: 'tool-call-approval',
        runId: 'restarted-run',
        from: 'AGENT',
        payload: { toolCallId: 'approval-1', toolName: 'confirm', args: {} },
      });
      await waitFor(() => expect(rendered.result.current.isAwaitingToolApproval).toBe(true));
      expect(rendered.result.current.isRunning).toBe(false);
    };
    const cleanup = () => {
      rendered.unmount();
      controller?.close();
    };
    return { ...rendered, emit, awaitApproval, approvalBodies, cleanup };
  };

  it.each(['approve', 'decline'] as const)('keeps the resumed run running after %s', async decision => {
    const { result, emit, awaitApproval, approvalBodies, cleanup } = setup(() =>
      HttpResponse.json({ accepted: true, runId: 'restarted-run', toolCallId: 'approval-1' }),
    );
    try {
      await awaitApproval();

      await act(async () => {
        if (decision === 'approve') await result.current.approveToolCall('approval-1');
        else await result.current.declineToolCall('approval-1');
      });

      expect(approvalBodies).toEqual([
        expect.objectContaining({ toolCallId: 'approval-1', approved: decision === 'approve' }),
      ]);
      expect(result.current.isAwaitingToolApproval).toBe(false);
      expect(result.current.isRunning).toBe(true);
      expect(result.current.activeRunId).toBe('restarted-run');

      await emit({
        type: 'tool-call-resumed',
        runId: 'restarted-run',
        from: 'AGENT',
        payload: { toolCallId: 'approval-1' },
      });
      expect(result.current.isRunning).toBe(true);
      expect(result.current.activeRunId).toBe('restarted-run');

      await emit({ type: 'thread-run-status', runId: 'restarted-run', from: 'AGENT', payload: { status: 'success' } });
      await waitFor(() => expect(result.current.isRunning).toBe(false));
      expect(result.current.activeRunId).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('stays idle until the last parallel approval is decided', async () => {
    const { result, emit, awaitApproval, cleanup } = setup(() =>
      HttpResponse.json({ accepted: true, runId: 'restarted-run', toolCallId: 'approval-1' }),
    );
    try {
      await awaitApproval();
      await emit({
        type: 'tool-call-approval',
        runId: 'restarted-run',
        from: 'AGENT',
        payload: { toolCallId: 'approval-2', toolName: 'confirm', args: {} },
      });

      await act(async () => {
        await result.current.approveToolCall('approval-1');
      });
      expect(result.current.isAwaitingToolApproval).toBe(true);
      expect(result.current.isRunning).toBe(false);

      await act(async () => {
        await result.current.declineToolCall('approval-2');
      });
      expect(result.current.isAwaitingToolApproval).toBe(false);
      expect(result.current.isRunning).toBe(true);
      expect(result.current.activeRunId).toBe('restarted-run');
    } finally {
      cleanup();
    }
  });

  it.each(['approve', 'decline'] as const)('returns to idle when the %s request fails', async decision => {
    const { result, awaitApproval, cleanup } = setup(() =>
      HttpResponse.json({ error: 'approval failed' }, { status: 500 }),
    );
    try {
      await awaitApproval();

      let failure: unknown;
      await act(async () => {
        try {
          if (decision === 'approve') await result.current.approveToolCall('approval-1');
          else await result.current.declineToolCall('approval-1');
        } catch (error) {
          failure = error;
        }
      });

      expect(failure).toBeInstanceOf(Error);
      expect(result.current.isRunning).toBe(false);
      expect(result.current.toolCallApprovals['approval-1']).toBeUndefined();
    } finally {
      cleanup();
    }
  });
});

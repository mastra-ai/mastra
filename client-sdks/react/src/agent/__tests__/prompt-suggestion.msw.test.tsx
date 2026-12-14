// @vitest-environment jsdom
import type { SendAgentMessageParams, StreamParams } from '@mastra/client-js';
import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { act, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { server } from '../../test/msw-server';
import { renderHookWithProviders, TEST_BASE_URL } from '../../test/render';
import { useChat } from '../hooks';
import type { MastraChatProps } from '../hooks';

/** The part of a `send-tool-approval` body these tests read. */
type ToolApprovalBody = { streamOptions?: Record<string, unknown> };

const encoder = new TextEncoder();
const sse = (chunk: unknown) => encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`);

const message = (id: string, role: 'user' | 'assistant', text: string): MastraDBMessage => ({
  id,
  role,
  threadId: 'thread-1',
  resourceId: 'resource-1',
  createdAt: new Date('2026-01-01T00:00:00Z'),
  content: { format: 2, parts: [{ type: 'text', text }] },
});

const conversation = [
  message('user-1', 'user', 'Plan a trip to Lisbon'),
  message('reply-1', 'assistant', 'Sure. Do you want museums or beaches?'),
];

const suggestionChunk = (afterMessageId: string, text = 'Museums, please') => ({
  type: 'data-prompt-suggestion',
  data: { threadId: 'thread-1', text, afterMessageId },
  transient: true,
});

/** An open thread subscription the test writes chunks to, plus a send-message route recording its bodies. */
const threadRoutes = () => {
  const sent: SendAgentMessageParams[] = [];
  let subscription: ReadableStreamDefaultController<Uint8Array> | undefined;
  server.use(
    http.post(`${TEST_BASE_URL}/api/agents/agent-1/threads/subscribe`, () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          subscription = controller;
        },
      });
      return new HttpResponse(body, { headers: { 'content-type': 'text/event-stream' } });
    }),
    http.post<never, SendAgentMessageParams>(
      `${TEST_BASE_URL}/api/agents/agent-1/send-message`,
      async ({ request }) => {
        sent.push(await request.json());
        return HttpResponse.json({ accepted: true, runId: 'run-2', signal: { id: 'signal-2' } });
      },
    ),
  );
  const emit = async (chunk: unknown) => {
    await waitFor(() => expect(subscription).toBeDefined());
    await act(async () => {
      subscription?.enqueue(sse(chunk));
    });
  };
  return { sent, emit };
};

const renderChat = (props: Partial<MastraChatProps> = {}) =>
  renderHookWithProviders(() =>
    useChat({
      agentId: 'agent-1',
      resourceId: 'resource-1',
      threadId: 'thread-1',
      enableThreadSignals: true,
      initialMessages: conversation,
      promptSuggestions: true,
      ...props,
    }),
  );

describe('useChat prompt suggestions', () => {
  describe('asking for a suggestion', () => {
    it('asks the run for a suggestion when suggestions are on', async () => {
      const { sent } = threadRoutes();
      const { result } = renderChat();

      await act(async () => {
        await result.current.sendMessage({ message: 'Museums', threadId: 'thread-1' });
      });

      expect(sent[0]?.ifIdle?.streamOptions).toMatchObject({ promptSuggestion: true });
    });

    it('does not ask when suggestions are off', async () => {
      const { sent } = threadRoutes();
      const { result } = renderChat({ promptSuggestions: false });

      await act(async () => {
        await result.current.sendMessage({ message: 'Museums', threadId: 'thread-1' });
      });

      expect(sent[0]?.ifIdle?.streamOptions).not.toHaveProperty('promptSuggestion');
    });

    it('does not ask on the legacy stream route, which has no subscription to receive it', async () => {
      const bodies: StreamParams[] = [];
      server.use(
        http.post<never, StreamParams>(`${TEST_BASE_URL}/api/agents/agent-1/stream`, async ({ request }) => {
          bodies.push(await request.json());
          return new HttpResponse('data: {"type":"finish","payload":{}}\n\n', {
            headers: { 'content-type': 'text/event-stream' },
          });
        }),
      );
      const { result } = renderChat({ enableThreadSignals: false });

      await act(async () => {
        await result.current.sendMessage({ message: 'Museums', threadId: 'thread-1' });
      });

      expect(bodies).toHaveLength(1);
      expect(bodies[0]).not.toHaveProperty('promptSuggestion');
    });
  });

  describe('asking again when a tool approval resumes the run', () => {
    /** A run waiting on a tool approval, plus the bodies of the approvals sent for it. */
    const runAwaitingApproval = async (props: Partial<MastraChatProps> = {}) => {
      threadRoutes();
      const approvals: ToolApprovalBody[] = [];
      server.use(
        http.post<never, ToolApprovalBody>(
          `${TEST_BASE_URL}/api/agents/agent-1/send-tool-approval`,
          async ({ request }) => {
            approvals.push(await request.json());
            return HttpResponse.json({ accepted: true, runId: 'run-2', toolCallId: 'call-1' });
          },
        ),
      );
      const chat = renderChat(props);
      await act(async () => {
        await chat.result.current.sendMessage({ message: 'Book the museum tour', threadId: 'thread-1' });
      });
      return { ...chat, approvals };
    };

    it.each(['approveToolCall', 'declineToolCall'] as const)('asks for a suggestion on %s', async decide => {
      const { result, approvals } = await runAwaitingApproval();

      await act(async () => {
        await result.current[decide]('call-1');
      });

      expect(approvals[0]?.streamOptions).toMatchObject({ promptSuggestion: true });
    });

    it('does not ask when suggestions are off', async () => {
      const { result, approvals } = await runAwaitingApproval({ promptSuggestions: false });

      await act(async () => {
        await result.current.approveToolCall('call-1');
      });

      expect(approvals).toHaveLength(1);
      expect(approvals[0]).not.toHaveProperty('streamOptions');
    });
  });

  describe('a suggestion pushed on the thread', () => {
    it('shows it when it follows the last message', async () => {
      const { emit } = threadRoutes();
      const { result } = renderChat();

      await emit(suggestionChunk('reply-1'));

      await waitFor(() => expect(result.current.promptSuggestion).toBe('Museums, please'));
    });

    it('ignores one that follows an older message', async () => {
      const { emit } = threadRoutes();
      const { result } = renderChat();

      await emit(suggestionChunk('user-1'));
      await emit({ type: 'thread-run-status', runId: 'run-1', from: 'AGENT', payload: { status: 'success' } });

      expect(result.current.promptSuggestion).toBeUndefined();
    });

    it('never becomes part of a message', async () => {
      const { emit } = threadRoutes();
      const { result } = renderChat();

      await emit(suggestionChunk('reply-1'));
      await waitFor(() => expect(result.current.promptSuggestion).toBe('Museums, please'));

      expect(result.current.messages.map(({ id }) => id)).toEqual(['user-1', 'reply-1']);
      const partTypes = result.current.messages.flatMap(({ content }) => content.parts.map(({ type }) => type));
      expect(partTypes).not.toContain('data-prompt-suggestion');
    });

    it('is hidden while a run is going and gone once a new run started', async () => {
      const { emit } = threadRoutes();
      const { result } = renderChat();
      await emit(suggestionChunk('reply-1'));
      await waitFor(() => expect(result.current.promptSuggestion).toBe('Museums, please'));

      await emit({ type: 'start', runId: 'run-2', from: 'AGENT', payload: {} });
      await waitFor(() => expect(result.current.isRunning).toBe(true));
      expect(result.current.promptSuggestion).toBeUndefined();

      await emit({ type: 'thread-run-status', runId: 'run-2', from: 'AGENT', payload: { status: 'aborted' } });
      await waitFor(() => expect(result.current.isRunning).toBe(false));
      expect(result.current.promptSuggestion).toBeUndefined();
    });

    it('is gone once the user sends a message', async () => {
      const { emit } = threadRoutes();
      const { result } = renderChat();
      await emit(suggestionChunk('reply-1'));
      await waitFor(() => expect(result.current.promptSuggestion).toBe('Museums, please'));

      await act(async () => {
        await result.current.sendMessage({ message: 'Beaches', threadId: 'thread-1' });
      });

      expect(result.current.promptSuggestion).toBeUndefined();
    });

    it('comes back when the message fails to send', async () => {
      const { emit } = threadRoutes();
      server.use(
        http.post(`${TEST_BASE_URL}/api/agents/agent-1/send-message`, () =>
          HttpResponse.json({ error: 'Server unavailable' }, { status: 500 }),
        ),
      );
      const { result } = renderChat();
      await emit(suggestionChunk('reply-1'));
      await waitFor(() => expect(result.current.promptSuggestion).toBe('Museums, please'));

      await act(async () => {
        await expect(result.current.sendMessage({ message: 'Beaches', threadId: 'thread-1' })).rejects.toThrow();
      });

      expect(result.current.messages.map(({ id }) => id)).toEqual(['user-1', 'reply-1']);
      expect(result.current.promptSuggestion).toBe('Museums, please');
    });

    it('is not shown when suggestions are off', async () => {
      const { emit } = threadRoutes();
      const { result } = renderChat({ promptSuggestions: false });

      await emit(suggestionChunk('reply-1'));
      await emit({ type: 'thread-run-status', runId: 'run-1', from: 'AGENT', payload: { status: 'success' } });

      expect(result.current.promptSuggestion).toBeUndefined();
    });
  });

  describe('a suggestion saved on the thread', () => {
    it('shows on load when it follows the last message', async () => {
      threadRoutes();
      const { result } = renderChat({
        initialPromptSuggestion: { text: 'Beaches, please', afterMessageId: 'reply-1' },
      });

      await waitFor(() => expect(result.current.promptSuggestion).toBe('Beaches, please'));
    });

    it('stays hidden on load when newer messages follow it', async () => {
      threadRoutes();
      const { result } = renderChat({
        initialPromptSuggestion: { text: 'Beaches, please', afterMessageId: 'user-1' },
      });

      await waitFor(() => expect(result.current.messages).toHaveLength(2));
      expect(result.current.promptSuggestion).toBeUndefined();
    });

    it('gives way to a newer pushed suggestion', async () => {
      const { emit } = threadRoutes();
      const { result } = renderChat({
        initialPromptSuggestion: { text: 'Beaches, please', afterMessageId: 'reply-1' },
      });
      await waitFor(() => expect(result.current.promptSuggestion).toBe('Beaches, please'));

      await emit(suggestionChunk('reply-1', 'Museums, please'));

      await waitFor(() => expect(result.current.promptSuggestion).toBe('Museums, please'));
    });
  });
});

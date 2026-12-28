// @vitest-environment jsdom
import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { act, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { server } from '../../test/msw-server';
import { renderHookWithProviders, TEST_BASE_URL } from '../../test/render';
import { useChat } from '../hooks';
import type { MastraChatProps } from '../hooks';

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

/** An open thread subscription the test writes chunks to, plus a send-message route that accepts. */
const threadRoutes = () => {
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
    http.post(`${TEST_BASE_URL}/api/agents/agent-1/send-message`, () =>
      HttpResponse.json({ accepted: true, runId: 'run-2', signal: { id: 'signal-2' } }),
    ),
  );
  const emit = async (chunk: unknown) => {
    await waitFor(() => expect(subscription).toBeDefined());
    await act(async () => {
      subscription?.enqueue(sse(chunk));
    });
  };
  return { emit };
};

const renderChat = (props: Partial<MastraChatProps> = {}) =>
  renderHookWithProviders(() =>
    useChat({
      agentId: 'agent-1',
      resourceId: 'resource-1',
      threadId: 'thread-1',
      enableThreadSignals: true,
      initialMessages: conversation,
      ...props,
    }),
  );

describe('useChat prompt suggestions', () => {
  describe('a suggestion pushed on the thread', () => {
    it('shows it when it follows the last message', async () => {
      const { emit } = threadRoutes();
      const { result } = renderChat();

      await emit(suggestionChunk('reply-1'));

      await waitFor(() => expect(result.current.promptSuggestion).toBe('Museums, please'));
    });

    it('shows it after a reply streamed live on the thread', async () => {
      const { emit } = threadRoutes();
      const { result } = renderChat();
      const live = (type: string, payload: Record<string, unknown> = {}) =>
        emit({ type, runId: 'run-2', from: 'AGENT', payload });

      await live('start', { messageId: 'reply-2' });
      await live('step-start', { messageId: 'reply-2' });
      await live('text-start', { id: 'text-1' });
      await live('text-delta', { id: 'text-1', text: 'Museums it is.' });
      await live('text-end', { id: 'text-1' });
      await live('finish');
      await live('thread-run-status', { status: 'success' });
      await waitFor(() => expect(result.current.isRunning).toBe(false));
      expect(result.current.messages.at(-1)?.id).toBe('reply-2');

      await emit(suggestionChunk('reply-2'));

      await waitFor(() => expect(result.current.promptSuggestion).toBe('Museums, please'));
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

    it('stays when only a reminder or a completion check follows the reply', async () => {
      const { emit } = threadRoutes();
      const { result } = renderChat({
        initialMessages: [
          ...conversation,
          {
            ...message('goal-1', 'assistant', 'Goal reached'),
            role: 'signal',
            content: {
              format: 2,
              parts: [{ type: 'text', text: 'Goal reached' }],
              metadata: { signal: { id: 'goal-1', type: 'reactive', attributes: { type: 'goal-judge' } } },
            },
          },
        ],
      });

      await emit(suggestionChunk('reply-1'));
      await waitFor(() => expect(result.current.promptSuggestion).toBe('Museums, please'));

      await emit({
        type: 'is-task-complete',
        runId: 'run-1',
        from: 'AGENT',
        payload: { iteration: 1, passed: true, results: [], duration: 1, timedOut: false, maxIterationReached: false },
      });
      await waitFor(() => expect(result.current.messages).toHaveLength(4));
      expect(result.current.promptSuggestion).toBe('Museums, please');
    });

    it('is gone once another person writes in the thread', async () => {
      const { emit } = threadRoutes();
      const { result } = renderChat({
        initialMessages: [
          ...conversation,
          {
            ...message('steer-1', 'user', 'Beaches'),
            role: 'signal',
            content: {
              format: 2,
              parts: [{ type: 'text', text: 'Beaches' }],
              metadata: { signal: { id: 'steer-1', type: 'user' } },
            },
          },
        ],
      });

      await emit(suggestionChunk('reply-1'));

      expect(result.current.messages).toHaveLength(3);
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

    it('comes with the stored messages of the subscription', async () => {
      const { emit } = threadRoutes();
      const { result } = renderChat({ initialMessages: undefined, withInitialHistory: true });

      await emit({
        type: 'thread-history',
        runId: '',
        from: 'AGENT',
        payload: {
          messages: conversation,
          hasMore: false,
          activeRunId: null,
          promptSuggestion: { text: 'Beaches, please', afterMessageId: 'reply-1' },
        },
      });

      await waitFor(() => expect(result.current.promptSuggestion).toBe('Beaches, please'));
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

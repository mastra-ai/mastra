// @vitest-environment jsdom
import type { SuggestNextPromptResponse } from '@mastra/client-js';
import { waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';

import { server } from '../../../test/msw-server';
import { renderHookWithProviders, TEST_BASE_URL } from '../../../test/render';
import { useAgentPromptSuggestion } from '../use-prompt-suggestion';
import type { UseAgentPromptSuggestionOptions } from '../use-prompt-suggestion';

const ROUTE = `${TEST_BASE_URL}/api/agents/planner/threads/:threadId/prompt-suggestion`;

const suggestion = (text: string, afterMessageId: string): SuggestNextPromptResponse => ({
  suggestion: { text, afterMessageId },
});

/** Answers each request with the next reply, and records what it was asked. */
function serveSuggestions(...replies: SuggestNextPromptResponse[]) {
  const asked = vi.fn<(request: { threadId: string; body: unknown }) => void>();
  let index = 0;
  server.use(
    http.post(ROUTE, async ({ request, params }) => {
      const text = await request.text();
      asked({ threadId: String(params.threadId), body: text ? JSON.parse(text) : undefined });
      return HttpResponse.json(replies[Math.min(index++, replies.length - 1)] ?? { suggestion: null });
    }),
  );
  return asked;
}

const renderSuggestion = (initialProps: UseAgentPromptSuggestionOptions) =>
  renderHookWithProviders((props: UseAgentPromptSuggestionOptions) => useAgentPromptSuggestion(props), {
    initialProps,
  });

const settle = () => new Promise(resolve => setTimeout(resolve, 50));

describe('useAgentPromptSuggestion', () => {
  describe('when a turn ends on a thread', () => {
    it('asks for a suggestion, and asks again after the next turn', async () => {
      const asked = serveSuggestions(suggestion('The 3-day one', 'a1'), suggestion('Book the hotel', 'a2'));
      const thread = { agentId: 'planner', threadId: 'thread-1' };
      const { result, rerender } = renderSuggestion({ ...thread, isRunning: true });

      rerender({ ...thread, isRunning: false });
      await waitFor(() => expect(result.current).toEqual({ text: 'The 3-day one', afterMessageId: 'a1' }));
      expect(asked).toHaveBeenCalledTimes(1);
      expect(asked).toHaveBeenLastCalledWith({ threadId: 'thread-1', body: undefined });

      rerender({ ...thread, isRunning: true });
      expect(result.current).toBeUndefined();

      rerender({ ...thread, isRunning: false });
      await waitFor(() => expect(result.current?.text).toBe('Book the hotel'));
      expect(asked).toHaveBeenCalledTimes(2);
    });

    it('sends the chat request context with the request', async () => {
      const asked = serveSuggestions({ suggestion: null });
      const props = { agentId: 'planner', threadId: 'thread-1', requestContext: { tier: 'free' } };
      const { rerender } = renderSuggestion({ ...props, isRunning: true });

      rerender({ ...props, isRunning: false });

      await waitFor(() =>
        expect(asked).toHaveBeenCalledWith({ threadId: 'thread-1', body: { requestContext: { tier: 'free' } } }),
      );
    });
  });

  describe('when a thread is only opened', () => {
    it('asks nothing, since no turn ended in view', async () => {
      const asked = serveSuggestions(suggestion('The 3-day one', 'a1'));

      const { result } = renderSuggestion({ agentId: 'planner', threadId: 'thread-1', isRunning: false });
      await settle();

      expect(asked).not.toHaveBeenCalled();
      expect(result.current).toBeUndefined();
    });
  });

  describe('when the agent has no suggestions or the chat has no thread', () => {
    it('asks nothing', async () => {
      const asked = serveSuggestions(suggestion('The 3-day one', 'a1'));
      const off = renderSuggestion({ agentId: 'planner', threadId: 'thread-1', isRunning: true, enabled: false });
      off.rerender({ agentId: 'planner', threadId: 'thread-1', isRunning: false, enabled: false });
      const noThread = renderSuggestion({ agentId: 'planner', isRunning: true });
      noThread.rerender({ agentId: 'planner', isRunning: false });
      await settle();

      expect(asked).not.toHaveBeenCalled();
      expect(off.result.current).toBeUndefined();
      expect(noThread.result.current).toBeUndefined();
    });
  });

  describe('when the chat moves to another thread', () => {
    it("drops the suggestion and doesn't ask there until a turn ends", async () => {
      const asked = serveSuggestions(suggestion('The 3-day one', 'a1'));
      const { result, rerender } = renderSuggestion({ agentId: 'planner', threadId: 'thread-1', isRunning: true });
      rerender({ agentId: 'planner', threadId: 'thread-1', isRunning: false });
      await waitFor(() => expect(result.current?.text).toBe('The 3-day one'));

      rerender({ agentId: 'planner', threadId: 'thread-2', isRunning: false });
      await settle();

      expect(result.current).toBeUndefined();
      expect(asked).toHaveBeenCalledTimes(1);
    });
  });

  describe('when the next run starts before the suggestion arrives', () => {
    it('aborts the pending request', async () => {
      const aborted = vi.fn();
      server.use(
        http.post(ROUTE, ({ request }) => {
          request.signal.addEventListener('abort', aborted, { once: true });
          return new Promise<never>(() => {});
        }),
      );
      const thread = { agentId: 'planner', threadId: 'thread-1' };
      const { rerender } = renderSuggestion({ ...thread, isRunning: true });
      rerender({ ...thread, isRunning: false });
      await settle();

      rerender({ ...thread, isRunning: true });

      await waitFor(() => expect(aborted).toHaveBeenCalled());
    });
  });
});

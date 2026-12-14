// @vitest-environment jsdom
import '@/test/inert-resize-observer';
import type { GetMemoryConfigResponse, SendAgentMessageParams } from '@mastra/client-js';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';

import { AgentChat } from '../agent-chat';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

const TURN = { timeout: 10_000 };
const SAVED = 'Three days, please';
const PUSHED = 'The 3-day one';

const message = (id: string, role: 'user' | 'assistant', text: string, minute: number) => ({
  id,
  role,
  threadId: 'thread-1',
  resourceId: 'planner',
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(),
  content: { format: 2, parts: [{ type: 'text', text }] },
});

const conversation = [
  message('user-1', 'user', 'Plan a weekend in Lisbon', 0),
  message('reply-1', 'assistant', 'Two days or three?', 1),
];

const encoder = new TextEncoder();

/**
 * A stored planner thread with an open live channel. `saved` is the suggestion the thread keeps in its metadata;
 * `push` writes a chunk to the channel, as the server does once a run's suggestion is ready.
 */
type Saved = { text: string; afterMessageId: string };

function servePlanner({ saved }: { saved?: Saved } = {}) {
  let stored = saved;
  const sent: SendAgentMessageParams[] = [];
  let threadReads = 0;
  let channel: ReadableStreamDefaultController<Uint8Array> | undefined;
  server.use(
    http.get(`${TEST_BASE_URL}/api/memory/config`, () =>
      HttpResponse.json<GetMemoryConfigResponse>({ config: { lastMessages: 10 } }),
    ),
    http.get(`${TEST_BASE_URL}/api/memory/threads/thread-1/messages`, () =>
      HttpResponse.json({ messages: [...conversation].reverse(), hasMore: false }),
    ),
    http.get(`${TEST_BASE_URL}/api/memory/threads/thread-1`, () => {
      threadReads++;
      return HttpResponse.json({
        id: 'thread-1',
        resourceId: 'planner',
        title: 'Lisbon',
        createdAt: conversation[0].createdAt,
        updatedAt: conversation[1].createdAt,
        metadata: stored ? { mastra: { promptSuggestion: stored } } : {},
      });
    }),
    http.post(`${TEST_BASE_URL}/api/agents/planner/threads/subscribe`, () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          channel = controller;
        },
      });
      return new HttpResponse(body, { headers: { 'content-type': 'text/event-stream' } });
    }),
    http.post<never, SendAgentMessageParams>(
      `${TEST_BASE_URL}/api/agents/planner/send-message`,
      async ({ request }) => {
        sent.push(await request.json());
        return HttpResponse.json({ accepted: true, runId: 'run-2', signal: { id: 'signal-2' } });
      },
    ),
  );
  const push = async (afterMessageId: string) => {
    await waitFor(() => expect(channel).toBeDefined(), TURN);
    channel?.enqueue(
      encoder.encode(
        `data: ${JSON.stringify({
          type: 'data-prompt-suggestion',
          data: { threadId: 'thread-1', text: PUSHED, afterMessageId },
          transient: true,
        })}\n\n`,
      ),
    );
  };
  const save = (suggestion: Saved) => {
    stored = suggestion;
  };
  return { sent, push, save, threadReads: () => threadReads };
}

const planner = ({ promptSuggestions = true, opening = 'first' } = {}) => (
  <MemoryRouter>
    <AgentChat
      key={opening}
      agentId="planner"
      agentName="Planner"
      threadId="thread-1"
      memory
      supportsMemory
      promptSuggestions={promptSuggestions}
      hideModelSwitcher
    />
  </MemoryRouter>
);

function renderPlanner(options: { promptSuggestions?: boolean } = {}) {
  renderWithProviders(planner(options));
  return screen.findByRole<HTMLTextAreaElement>('textbox', undefined, TURN);
}

const placeholderOf = (input: HTMLTextAreaElement) => input.getAttribute('placeholder');

describe('the Studio composer', () => {
  describe('a suggestion pushed on the thread', () => {
    it("offers the agent's guess once it follows the last reply, and Tab puts it in the draft without sending", async () => {
      const user = userEvent.setup();
      const { push, sent } = servePlanner();
      const input = await renderPlanner();
      expect(await screen.findByText('Two days or three?', undefined, TURN)).toBeTruthy();

      await push('reply-1');

      await waitFor(() => expect(placeholderOf(input)).toBe(PUSHED), TURN);
      // The guess takes the placeholder's place on screen, never the input's name.
      expect(screen.getByRole('textbox', { name: 'Message' })).toBe(input);
      await user.click(input);
      await user.tab();
      expect(input.value).toBe(PUSHED);
      expect(sent).toHaveLength(0);
    });

    it('ignores a guess made for an older message', async () => {
      const { push } = servePlanner({ saved: { text: SAVED, afterMessageId: 'reply-1' } });
      const input = await renderPlanner();
      await waitFor(() => expect(placeholderOf(input)).toBe(SAVED), TURN);

      await push('user-1');

      await waitFor(() => expect(placeholderOf(input)).toBe('Enter your message'), TURN);
    });
  });

  describe('a suggestion saved on the thread', () => {
    it('is offered when the conversation is reopened', async () => {
      servePlanner({ saved: { text: SAVED, afterMessageId: 'reply-1' } });
      const input = await renderPlanner();

      await waitFor(() => expect(placeholderOf(input)).toBe(SAVED), TURN);
    });

    it('is offered when the conversation is reopened after the guess was saved', async () => {
      const { save, threadReads } = servePlanner();
      const { rerender } = renderWithProviders(planner());
      await waitFor(() => expect(threadReads()).toBe(1), TURN);

      save({ text: SAVED, afterMessageId: 'reply-1' });
      rerender(planner({ opening: 'again' }));

      const input = await screen.findByRole<HTMLTextAreaElement>('textbox', undefined, TURN);
      await waitFor(() => expect(placeholderOf(input)).toBe(SAVED), TURN);
    });

    it('stays hidden when newer messages follow it', async () => {
      const { threadReads } = servePlanner({ saved: { text: SAVED, afterMessageId: 'user-1' } });
      const input = await renderPlanner();
      expect(await screen.findByText('Two days or three?', undefined, TURN)).toBeTruthy();
      await waitFor(() => expect(threadReads()).toBe(1), TURN);

      expect(placeholderOf(input)).toBe('Enter your message');
    });
  });

  describe('sending', () => {
    it('drops the offered suggestion without asking the run for one', async () => {
      const user = userEvent.setup();
      const { sent } = servePlanner({ saved: { text: SAVED, afterMessageId: 'reply-1' } });
      const input = await renderPlanner();
      await waitFor(() => expect(placeholderOf(input)).toBe(SAVED), TURN);

      await user.type(input, 'Three{Enter}');

      await waitFor(() => expect(sent).toHaveLength(1), TURN);
      expect(sent[0]?.ifIdle?.streamOptions).not.toHaveProperty('promptSuggestion');
      expect(placeholderOf(input)).not.toBe(SAVED);
    });

    it('reads no saved suggestion when the agent does not suggest prompts', async () => {
      const user = userEvent.setup();
      const { sent, threadReads } = servePlanner({ saved: { text: SAVED, afterMessageId: 'reply-1' } });
      const input = await renderPlanner({ promptSuggestions: false });
      expect(await screen.findByText('Two days or three?', undefined, TURN)).toBeTruthy();

      await user.type(input, 'Three{Enter}');

      await waitFor(() => expect(sent).toHaveLength(1), TURN);
      expect(sent[0]?.ifIdle?.streamOptions).not.toHaveProperty('promptSuggestion');
      expect(threadReads()).toBe(0);
      expect(placeholderOf(input)).toBe('Enter your message');
    });
  });
});

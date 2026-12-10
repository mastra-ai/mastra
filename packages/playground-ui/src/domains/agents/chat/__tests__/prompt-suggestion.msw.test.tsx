// @vitest-environment jsdom
import '@/test/inert-resize-observer';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import type { GetMemoryConfigResponse, StreamParams, SuggestNextPromptResponse } from '@mastra/client-js';
import { Agent } from '@mastra/core/agent';
import { InMemoryStore } from '@mastra/core/storage';
import { Memory } from '@mastra/memory';
import { MastraReactProvider } from '@mastra/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ChatProvider } from '../chat-provider';
import { Thread } from '../thread';
import { server } from '@/test/msw-server';

const BASE_URL = 'http://localhost:4111';
const TURN = { timeout: 10_000 };
const REPLY = 'Two days or three?';
const SUGGESTION = 'The 3-day one';

type SignalsWindow = Window & { MASTRA_AGENT_SIGNALS?: string };

beforeEach(() => {
  // The plain stream route keeps the run to one request, which a test server can answer.
  (window as SignalsWindow).MASTRA_AGENT_SIGNALS = 'false';
});

afterEach(() => {
  cleanup();
  delete (window as SignalsWindow).MASTRA_AGENT_SIGNALS;
});

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

/** A planner agent whose replies stream from one mock model, and whose suggestions come from another. */
function servePlanner() {
  const suggesterPrompts: string[] = [];
  const agent = new Agent({
    id: 'planner',
    name: 'Planner',
    instructions: 'Plan trips.',
    model: new MockLanguageModelV2({
      doStream: async () => ({
        stream: convertArrayToReadableStream([
          { type: 'stream-start' as const, warnings: [] },
          { type: 'text-start' as const, id: 't' },
          { type: 'text-delta' as const, id: 't', delta: REPLY },
          { type: 'text-end' as const, id: 't' },
          { type: 'finish' as const, finishReason: 'stop' as const, usage },
        ]),
        rawCall: { rawPrompt: [], rawSettings: {} },
      }),
    }),
    memory: new Memory({ storage: new InMemoryStore() }),
    promptSuggestions: {
      model: new MockLanguageModelV2({
        doGenerate: async ({ prompt }) => {
          suggesterPrompts.push(JSON.stringify(prompt));
          return {
            content: [{ type: 'text' as const, text: SUGGESTION }],
            finishReason: 'stop' as const,
            usage,
            rawCall: { rawPrompt: [], rawSettings: {} },
            warnings: [],
          };
        },
      }),
    },
  });

  const streams: StreamParams[] = [];
  server.use(
    // The chat reads the agent's memory settings once it knows the agent has memory.
    http.get(`${BASE_URL}/api/memory/config`, () =>
      HttpResponse.json<GetMemoryConfigResponse>({ config: { lastMessages: 10 } }),
    ),
    http.post(`${BASE_URL}/api/agents/planner/stream`, async ({ request }) => {
      const body = (await request.json()) as StreamParams;
      streams.push(body);
      const stream = await agent.stream(body.messages, { memory: body.memory });
      const encoder = new TextEncoder();
      const sse = new ReadableStream({
        async start(controller) {
          for await (const chunk of stream.fullStream) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
          }
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      });
      return new HttpResponse(sse, { headers: { 'content-type': 'text/event-stream' } });
    }),
    http.post(`${BASE_URL}/api/agents/planner/threads/:threadId/prompt-suggestion`, async ({ params }) => {
      const suggestion = await agent.suggestNextPrompt({ threadId: String(params.threadId), resourceId: 'planner' });
      return HttpResponse.json<SuggestNextPromptResponse>({ suggestion });
    }),
  );
  return { streams, suggesterPrompts };
}

function renderPlanner({ promptSuggestions }: { promptSuggestions: boolean }) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MastraReactProvider baseUrl={BASE_URL}>
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <ChatProvider agentId="planner" threadId="thread-1" promptSuggestions={promptSuggestions}>
            <Thread agentId="planner" agentName="Planner" threadId="thread-1" hideModelSwitcher />
          </ChatProvider>
        </MemoryRouter>
      </QueryClientProvider>
    </MastraReactProvider>,
  );
}

describe('the Studio composer', () => {
  it(
    "offers the agent's guess at the next message once a reply lands, and Tab puts it in the draft without sending",
    { timeout: 30_000 },
    async () => {
      const user = userEvent.setup();
      const { streams, suggesterPrompts } = servePlanner();
      renderPlanner({ promptSuggestions: true });
      const input = screen.getByRole<HTMLTextAreaElement>('textbox');

      await user.type(input, 'Plan a weekend in Lisbon{Enter}');
      expect(await screen.findByText(REPLY, undefined, TURN)).toBeTruthy();

      await waitFor(() => expect(input.getAttribute('placeholder')).toBe(SUGGESTION), TURN);
      expect(suggesterPrompts).toHaveLength(1);
      expect(suggesterPrompts[0]).toContain(`User: Plan a weekend in Lisbon\\nAssistant: ${REPLY}`);

      await user.click(input);
      await user.tab();

      expect(input.value).toBe(SUGGESTION);
      expect(streams).toHaveLength(1);
    },
  );

  it('asks for nothing when the agent does not suggest prompts', { timeout: 30_000 }, async () => {
    const user = userEvent.setup();
    const { suggesterPrompts } = servePlanner();
    let asked = 0;
    server.use(
      http.post(`${BASE_URL}/api/agents/planner/threads/:threadId/prompt-suggestion`, () => {
        asked++;
        return HttpResponse.json<SuggestNextPromptResponse>({ suggestion: null });
      }),
    );
    renderPlanner({ promptSuggestions: false });
    const input = screen.getByRole<HTMLTextAreaElement>('textbox');

    await user.type(input, 'Plan a weekend in Lisbon{Enter}');
    expect(await screen.findByText(REPLY, undefined, TURN)).toBeTruthy();
    await new Promise(resolve => setTimeout(resolve, 100));

    expect(asked).toBe(0);
    expect(suggesterPrompts).toHaveLength(0);
    expect(input.getAttribute('placeholder')).toBe('Enter your message');
  });
});

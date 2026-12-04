// @vitest-environment jsdom
import '@/test/inert-resize-observer';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import type { MastraClient, StreamParams } from '@mastra/client-js';
import { Agent } from '@mastra/core/agent';
import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { Memory } from '@mastra/memory';
import { MastraReactProvider } from '@mastra/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { ChatProvider } from '@/domains/agents/chat/chat-provider';
import { useChatMessages, useChatSend } from '@/domains/chat/context/chat-context';
import { MessageRow } from '@/domains/chat/messages/message-row';
import { server } from '@/test/msw-server';

const BASE_URL = 'http://localhost:4111';
const AGENT_ID = 'shop';
const THREAD_ID = 'thread-1';
const RESOURCE_ID = 'user';
const TURN = { timeout: 10_000 };

afterEach(cleanup);

type ResumeStream = ReturnType<MastraClient['getAgent']>['resumeStream'];
/** What Studio posts to `resume-stream`: the client's `resumeStream` options plus its resume data. */
type ResumeBody = Parameters<ResumeStream>[1] & { resumeData: Parameters<ResumeStream>[0] };

const SIZE_SCHEMA = { type: 'object', properties: { size: { type: 'string' } }, required: ['size'] };

/** A model that calls `pick_size` once, then answers with the size it got. */
function modelPickingSize() {
  let calls = 0;
  const finish = (finishReason: 'tool-calls' | 'stop') => ({
    type: 'finish' as const,
    finishReason,
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  });
  return new MockLanguageModelV2({
    doStream: async () => {
      calls++;
      return {
        stream: convertArrayToReadableStream(
          calls === 1
            ? [
                { type: 'stream-start' as const, warnings: [] },
                {
                  type: 'tool-call' as const,
                  toolCallId: 'call-1',
                  toolName: 'pick_size',
                  input: JSON.stringify({ question: 'Which size?' }),
                },
                finish('tool-calls'),
              ]
            : [
                { type: 'stream-start' as const, warnings: [] },
                { type: 'text-start' as const, id: 't' },
                { type: 'text-delta' as const, id: 't', delta: 'You picked L.' },
                { type: 'text-end' as const, id: 't' },
                finish('stop'),
              ],
        ),
        rawCall: { rawPrompt: [], rawSettings: {} },
      };
    },
  });
}

const sse = (stream: { fullStream: AsyncIterable<unknown> }) => {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    async start(controller) {
      for await (const chunk of stream.fullStream) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
      }
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new HttpResponse(body, { headers: { 'content-type': 'text/event-stream' } });
};

/**
 * Serves an agent with a plain human-in-the-loop tool: it suspends with its question and resumes with
 * the answer. Core stores its resume schema with the suspension; `schemaInPayload` also sends it in
 * the payload, the only place a live page can read it from.
 */
function serveAgent({ schemaInPayload }: { schemaInPayload: boolean }) {
  const storage = new InMemoryStore();
  const memory = new Memory({ storage });
  const pickSize = createTool({
    id: 'pick_size',
    description: 'Ask the user for a size',
    inputSchema: z.object({ question: z.string() }),
    resumeSchema: z.object({ size: z.string() }),
    execute: async ({ question }, context) => {
      const resumeData = context.agent?.resumeData;
      if (!resumeData) {
        return context.agent?.suspend(schemaInPayload ? { question, resumeSchema: SIZE_SCHEMA } : { question });
      }
      return { size: resumeData.size };
    },
  });
  const agent = new Agent({
    id: AGENT_ID,
    name: AGENT_ID,
    instructions: 'Ask for sizes.',
    model: modelPickingSize(),
    tools: { pick_size: pickSize },
    memory,
  });
  new Mastra({ agents: { [AGENT_ID]: agent }, storage, logger: false });
  const resumes: ResumeBody[] = [];

  server.use(
    http.get(`${BASE_URL}/api/mcp/v0/servers`, () => HttpResponse.json({ servers: [], totalCount: 0 })),
    http.post(`${BASE_URL}/api/agents/${AGENT_ID}/stream`, async ({ request }) => {
      const body = (await request.json()) as StreamParams;
      return sse(await agent.stream(body.messages, { memory: { thread: THREAD_ID, resource: RESOURCE_ID } }));
    }),
    http.post(`${BASE_URL}/api/agents/${AGENT_ID}/resume-stream`, async ({ request }) => {
      const body = (await request.json()) as ResumeBody;
      resumes.push(body);
      return sse(
        await agent.resumeStream(body.resumeData, {
          runId: body.runId,
          toolCallId: body.toolCallId,
          memory: { thread: THREAD_ID, resource: RESOURCE_ID },
        }),
      );
    }),
  );
  const storedThread = async (): Promise<MastraDBMessage[]> =>
    (await memory.recall({ threadId: THREAD_ID, resourceId: RESOURCE_ID })).messages;
  return { resumes, storedThread };
}

function Transcript() {
  const messages = useChatMessages();
  const send = useChatSend();
  return (
    <>
      <button onClick={() => void send({ message: 'Order a shirt' })}>Ask</button>
      {messages.map(message => (
        <MessageRow key={message.id} message={message} />
      ))}
    </>
  );
}

function renderChat(initialMessages?: MastraDBMessage[]) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MastraReactProvider baseUrl={BASE_URL}>
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <ChatProvider
            agentId={AGENT_ID}
            threadId={THREAD_ID}
            supportsMemory={false}
            initialMessages={initialMessages}
          >
            <Transcript />
          </ChatProvider>
        </MemoryRouter>
      </QueryClientProvider>
    </MastraReactProvider>,
  );
}

/** The generic tool card asks for the size through a form, below the question. */
async function sizeForm() {
  const form = await screen.findByTestId('tool-resume', undefined, TURN);
  expect(form.closest('[data-testid="tool-badge"]')).toBeTruthy();
  const question = within(form).getByTestId('tool-resume-payload').textContent;
  expect(question).toContain('Which size?');
  // The schema the payload carries is for the form, not part of the question.
  expect(question).not.toContain('properties');
  expect(within(form).queryByTestId('tool-resume-json')).toBeNull();
  return form;
}

/** Answers "L", then follows the resumed run to its result. */
async function answerAndFinish(form: HTMLElement, resumes: ResumeBody[]) {
  fireEvent.change(within(form).getByRole('textbox', { name: /size/i }), { target: { value: 'L' } });
  fireEvent.click(within(form).getByRole('button', { name: 'Resume' }));

  await waitFor(() => expect(resumes).toHaveLength(1), TURN);
  expect(resumes[0]).toMatchObject({ resumeData: { size: 'L' }, toolCallId: 'call-1' });

  await screen.findByText('You picked L.', undefined, TURN);
  expect(screen.queryByTestId('tool-resume')).toBeNull();
  const card = screen.getByTestId('tool-badge');
  if (!within(card).queryByTestId('tool-result')) {
    const [toggle] = within(card).getAllByRole('button');
    if (toggle) fireEvent.click(toggle);
  }
  expect(within(card).getByTestId('tool-result').textContent).toContain('"size": "L"');
}

describe('a plain tool suspended for an answer', () => {
  it(
    "asks through its payload's resume schema live, resumes the run and shows the result",
    { timeout: 30_000 },
    async () => {
      const { resumes } = serveAgent({ schemaInPayload: true });
      renderChat();
      fireEvent.click(screen.getByRole('button', { name: 'Ask' }));

      await answerAndFinish(await sizeForm(), resumes);
    },
  );

  it('asks through the schema core sends with the suspension, live', { timeout: 30_000 }, async () => {
    const { resumes } = serveAgent({ schemaInPayload: false });
    renderChat();
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));

    await answerAndFinish(await sizeForm(), resumes);
  });

  it('asks through the schema core stored after a reload, and resumes from there', { timeout: 30_000 }, async () => {
    const { resumes, storedThread } = serveAgent({ schemaInPayload: false });
    const live = renderChat();
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
    await sizeForm();

    const stored = await storedThread();
    live.unmount();
    renderChat(stored);

    await answerAndFinish(await sizeForm(), resumes);
  });
});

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
import { createPsychoscriptTool } from '@mastra/psychoscript';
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
const AGENT_ID = 'sizes';
const THREAD_ID = 'thread-1';
const RESOURCE_ID = 'user';
const TURN = { timeout: 10_000 };
const PROGRAM = [
  'const issue = await tools["linear.get_issue"]({ id: "COR-1683" });',
  'const reply = await tools.askHuman({ question: "Which size?" });',
  'return [issue.id, reply.size];',
].join('\n');
const ASK_USER_PROGRAM =
  'const reply = await tools.ask_user({ question: "Which team?", options: [{ label: "Platform" }, { label: "Growth" }] });\nreturn reply.content;';
const askUserQuestion = z.object({
  question: z.string(),
  options: z.array(z.object({ label: z.string() })).optional(),
});

afterEach(cleanup);

type ResumeStream = ReturnType<MastraClient['getAgent']>['resumeStream'];
/** What Studio posts to `resume-stream`: the client's `resumeStream` options plus its resume data. */
type ResumeBody = Parameters<ResumeStream>[1] & { resumeData: Parameters<ResumeStream>[0] };

const latch = () => {
  let open: () => void = () => {};
  const opened = new Promise<void>(resolve => {
    open = resolve;
  });
  return { opened, open };
};

/** A model that runs the program once, then answers with what it returned. */
function modelRunningProgram(program: string) {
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
                  toolName: 'execute',
                  input: JSON.stringify({ code: program }),
                },
                finish('tool-calls'),
              ]
            : [
                { type: 'stream-start' as const, warnings: [] },
                { type: 'text-start' as const, id: 't' },
                { type: 'text-delta' as const, id: 't', delta: 'The size is L.' },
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
 * Serves an agent with the real `@mastra/psychoscript` tool whose nested `askHuman` suspends for an
 * answer, the way a human-in-the-loop tool does. Once answered, it waits on `answered` so the test
 * sees the call running again before the program finishes.
 */
function serveAgent(program = PROGRAM) {
  const answered = latch();
  const storage = new InMemoryStore();
  const memory = new Memory({ storage });
  const execute = createPsychoscriptTool({
    tools: {
      'linear.get_issue': createTool({
        id: 'linear.get_issue',
        description: 'Get an issue',
        inputSchema: z.object({ id: z.string() }),
        execute: async ({ id }) => ({ id }),
      }),
      askHuman: createTool({
        id: 'askHuman',
        description: 'Ask the user a question',
        inputSchema: z.object({ question: z.string() }),
        suspendSchema: z.object({ question: z.string() }),
        resumeSchema: z.object({ size: z.string() }),
        execute: async ({ question }, context) => {
          const resumeData = context.agent?.resumeData;
          if (!resumeData) return context.agent?.suspend({ question });
          await answered.opened;
          return { size: resumeData.size };
        },
      }),
      ask_user: createTool({
        id: 'ask_user',
        description: 'Ask the user a question with suggested answers',
        inputSchema: askUserQuestion,
        suspendSchema: askUserQuestion,
        resumeSchema: z.union([z.string(), z.array(z.string())]),
        execute: async (question, context) => {
          const answer = context.agent?.resumeData;
          if (answer === undefined) return context.agent?.suspend(question);
          return { content: String(answer) };
        },
      }),
    },
  });
  const agent = new Agent({
    id: AGENT_ID,
    name: AGENT_ID,
    instructions: 'Use code.',
    model: modelRunningProgram(program),
    tools: { execute },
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
  return { answered, resumes, storedThread };
}

function Transcript() {
  const messages = useChatMessages();
  const send = useChatSend();
  return (
    <>
      <button onClick={() => void send({ message: 'Which size for COR-1683?' })}>Ask</button>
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

const rowStates = () =>
  within(screen.getByTestId('code-mode-calls'))
    .getAllByTestId('code-mode-call')
    .map(row => [
      within(row).getByText(/^(linear\.get_issue|askHuman)$/).textContent,
      row.getAttribute('data-call-status'),
    ]);

/** The card asks for the size through the nested tool's resume schema: a form, not JSON. */
async function sizeForm() {
  const form = await screen.findByTestId('tool-resume', undefined, TURN);
  expect(within(form).getByTestId('tool-resume-payload').textContent).toContain('Which size?');
  expect(within(form).queryByTestId('tool-resume-json')).toBeNull();
  expect(rowStates()).toEqual([
    ['linear.get_issue', 'success'],
    ['askHuman', 'suspended'],
  ]);
  return form;
}

/** Answers "L", then follows the resumed run to its result. */
async function answerAndFinish(
  form: HTMLElement,
  { answered, resumes }: Pick<ReturnType<typeof serveAgent>, 'answered' | 'resumes'>,
) {
  fireEvent.change(within(form).getByRole('textbox', { name: /size/i }), { target: { value: 'L' } });
  fireEvent.click(within(form).getByRole('button', { name: 'Resume' }));

  await waitFor(() => expect(resumes).toHaveLength(1), TURN);
  expect(resumes[0]).toMatchObject({ resumeData: { size: 'L' }, toolCallId: 'call-1' });

  // Answered: the question goes and the parked call runs again.
  await waitFor(() => expect(screen.queryByTestId('tool-resume')).toBeNull(), TURN);
  await waitFor(
    () =>
      expect(rowStates()).toEqual([
        ['linear.get_issue', 'success'],
        ['askHuman', 'running'],
      ]),
    TURN,
  );

  answered.open();
  await screen.findByText('The size is L.', undefined, TURN);
  await waitFor(
    () =>
      expect(rowStates()).toEqual([
        ['linear.get_issue', 'success'],
        ['askHuman', 'success'],
      ]),
    TURN,
  );
  expect(screen.getByTestId('code-mode-result').textContent).toContain('L');
}

describe('a Code Mode call parked on a nested suspend', () => {
  it(
    'asks through a form live, resumes the run with the answer and shows the result',
    { timeout: 30_000 },
    async () => {
      const backend = serveAgent();
      renderChat();
      fireEvent.click(screen.getByRole('button', { name: 'Ask' }));

      // The payload carries the nested tool's resume schema, which the live suspension record drops.
      await answerAndFinish(await sizeForm(), backend);
    },
  );

  it('asks through a form after a reload too, and resumes from there', { timeout: 30_000 }, async () => {
    const backend = serveAgent();
    const live = renderChat();
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
    await sizeForm();

    const stored = await backend.storedThread();
    live.unmount();
    renderChat(stored);

    await answerAndFinish(await sizeForm(), backend);
  });

  it(
    "asks a nested ask_user through ask_user's own card and resumes with the picked answer",
    { timeout: 30_000 },
    async () => {
      const { resumes } = serveAgent(ASK_USER_PROGRAM);
      renderChat();
      fireEvent.click(screen.getByRole('button', { name: 'Ask' }));

      const options = await screen.findByRole('radiogroup', { name: 'Which team?' }, TURN);
      expect(screen.queryByTestId('tool-resume')).toBeNull();
      fireEvent.click(within(options).getByRole('radio', { name: 'Platform' }));

      await waitFor(() => expect(resumes).toHaveLength(1), TURN);
      expect(resumes[0]).toMatchObject({ resumeData: 'Platform', toolCallId: 'call-1' });
      await waitFor(() => expect(screen.getByTestId('code-mode-result').textContent).toContain('Platform'), TURN);
    },
  );
});

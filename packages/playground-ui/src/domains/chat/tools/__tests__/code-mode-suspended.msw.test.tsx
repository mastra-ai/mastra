// @vitest-environment jsdom
import '@/test/inert-resize-observer';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import type { StreamParams } from '@mastra/client-js';
import { Agent } from '@mastra/core/agent';
import type { MastraDBMessage } from '@mastra/core/agent/message-list';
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

import type { CodeModeProgressEvent, CodeModeSuspension } from '../code-mode';
import { ChatProvider } from '@/domains/agents/chat/chat-provider';
import { useChatMessages, useChatSend } from '@/domains/chat/context/chat-context';
import { MessageRow } from '@/domains/chat/messages/message-row';
import { server } from '@/test/msw-server';

const BASE_URL = 'http://localhost:4111';
const AGENT_ID = 'code-mode';
const THREAD_ID = 'thread-1';
const TURN = { timeout: 10_000 };

afterEach(cleanup);

/** A model that calls the Code Mode tool once with a program. */
function modelCallingExecute() {
  return new MockLanguageModelV2({
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'stream-start' as const, warnings: [] },
        {
          type: 'tool-call' as const,
          toolCallId: 'call-1',
          toolName: 'execute',
          input: JSON.stringify({ code: 'await tools["linear.save_issue"]({ title: "x" });' }),
        },
        {
          type: 'finish' as const,
          finishReason: 'tool-calls' as const,
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        },
      ]),
      rawCall: { rawPrompt: [], rawSettings: {} },
    }),
  });
}

type Suspend = (payload: unknown, options?: Record<string, unknown>) => Promise<void> | undefined;

/**
 * Serves an agent whose Code Mode tool runs one nested call to completion, starts a second and
 * suspends on it the way `@mastra/psychoscript` does. Returns the agent's memory for a reload.
 */
function serveSuspendingAgent(suspendOn: (suspend: Suspend) => Promise<void> | undefined) {
  const memory = new Memory({ storage: new InMemoryStore() });
  const tool = createTool({
    id: 'execute',
    description: 'Runs a program',
    inputSchema: z.object({ code: z.string() }),
    execute: async (_input, context) => {
      const write = (data: CodeModeProgressEvent['data']) =>
        context.writer?.write({ type: 'data-code-mode-call', data, transient: true });
      await write({
        key: 'k1',
        tool: 'linear.get_issue',
        status: 'running',
        input: { id: 'COR-1683' },
        startedAt: Date.now(),
      });
      await write({ key: 'k1', tool: 'linear.get_issue', status: 'success', durationMs: 12 });
      await write({
        key: 'k2',
        tool: 'linear.save_issue',
        status: 'running',
        input: { title: 'x' },
        startedAt: Date.now(),
      });
      await suspendOn((payload, options) => context.agent?.suspend(payload, options));
      return undefined;
    },
  });
  const agent = new Agent({
    id: AGENT_ID,
    name: AGENT_ID,
    instructions: 'Use code.',
    model: modelCallingExecute(),
    tools: { execute: tool },
    memory,
  });

  server.use(
    http.get(`${BASE_URL}/api/mcp/v0/servers`, () => HttpResponse.json({ servers: [], totalCount: 0 })),
    http.post(`${BASE_URL}/api/agents/${AGENT_ID}/stream`, async ({ request }) => {
      const body = (await request.json()) as StreamParams;
      const stream = await agent.stream(body.messages, { memory: { thread: THREAD_ID, resource: 'user' } });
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
  );
  return memory;
}

function Transcript() {
  const messages = useChatMessages();
  const send = useChatSend();
  return (
    <>
      <button onClick={() => void send({ message: 'File the issue' })}>Ask</button>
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
    .map(row => [within(row).getByText(/^linear\./).textContent, row.getAttribute('data-call-status')]);

const openCard = async () => {
  const card = await screen.findByTestId('code-mode-badge', undefined, TURN);
  // A card waiting for approval is already open and cannot fold.
  if (!within(card).queryByTestId('code-mode-calls')) {
    const [toggle] = within(card).getAllByRole('button', { name: /execute/ });
    if (toggle) fireEvent.click(toggle);
  }
  return card;
};

/** What the agent stored for the thread, as a reloaded page receives it. */
const storedThread = async (memory: Memory) =>
  (await memory.recall({ threadId: THREAD_ID, resourceId: 'user' })).messages;

describe('a Code Mode call suspended by a nested call', () => {
  const codeModeSuspension: CodeModeSuspension = {
    type: 'code-mode-suspended',
    checkpoint: 'ckpt-1',
    call: { key: 'k2', tool: 'linear.save_issue' },
    suspendPayload: { question: 'Which team?' },
    toolCalls: [{ key: 'k1', tool: 'linear.get_issue', status: 'success', input: { id: 'COR-1683' }, durationMs: 12 }],
  };

  it('shows the calls before it and the suspended one, live and after a reload', { timeout: 30_000 }, async () => {
    const memory = serveSuspendingAgent(suspend => suspend(codeModeSuspension));
    const live = renderChat();
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));

    await openCard();
    await waitFor(
      () =>
        expect(rowStates()).toEqual([
          ['linear.get_issue', 'success'],
          ['linear.save_issue', 'suspended'],
        ]),
      TURN,
    );

    const stored = await storedThread(memory);
    live.unmount();
    renderChat(stored);

    await openCard();
    expect(rowStates()).toEqual([
      ['linear.get_issue', 'success'],
      ['linear.save_issue', 'suspended'],
    ]);
  });

  // Written against the payload shape: `@mastra/psychoscript` is adding `resumeSchema` to it.
  const fieldSchema = (field: string) => ({
    type: 'object',
    properties: { [field]: { type: 'string' } },
    required: [field],
  });
  const answerControls = () => {
    const resume = screen.getByTestId('tool-resume');
    return {
      team: within(resume).queryByRole('textbox', { name: /team/i }),
      project: within(resume).queryByRole('textbox', { name: /project/i }),
      json: within(resume).queryByTestId('tool-resume-json'),
    };
  };

  it("asks through the payload's resume schema, live and after a reload", { timeout: 30_000 }, async () => {
    const memory = serveSuspendingAgent(suspend =>
      suspend(
        { ...codeModeSuspension, resumeSchema: fieldSchema('team') },
        // What core stores with the record; the payload's schema wins over it.
        { resumeSchema: JSON.stringify(fieldSchema('project')) },
      ),
    );
    const live = renderChat();
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));

    await screen.findByTestId('tool-resume', undefined, TURN);
    expect(answerControls()).toMatchObject({ project: null, json: null });
    expect(answerControls().team).toBeTruthy();

    const stored = await storedThread(memory);
    live.unmount();
    renderChat(stored);

    await screen.findByTestId('tool-resume', undefined, TURN);
    expect(answerControls()).toMatchObject({ project: null, json: null });
    expect(answerControls().team).toBeTruthy();
  });

  it("falls back to the suspension record's schema, live and after a reload", { timeout: 30_000 }, async () => {
    const memory = serveSuspendingAgent(suspend =>
      suspend(codeModeSuspension, { resumeSchema: JSON.stringify(fieldSchema('project')) }),
    );
    const live = renderChat();
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));

    await screen.findByTestId('tool-resume', undefined, TURN);
    expect(answerControls()).toMatchObject({ team: null, json: null });
    expect(answerControls().project).toBeTruthy();

    const stored = await storedThread(memory);
    live.unmount();
    renderChat(stored);

    await screen.findByTestId('tool-resume', undefined, TURN);
    expect(answerControls()).toMatchObject({ team: null, json: null });
    expect(answerControls().project).toBeTruthy();
  });

  it('falls back to JSON when no schema says what the answer is', { timeout: 30_000 }, async () => {
    serveSuspendingAgent(suspend => suspend(codeModeSuspension));
    renderChat();
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));

    await screen.findByTestId('tool-resume', undefined, TURN);
    expect(answerControls()).toMatchObject({ team: null, project: null });
    expect(answerControls().json).toBeTruthy();
  });
});

describe('a Code Mode call waiting for approval of a nested call', () => {
  it('shows the calls before it and the waiting one, live and after a reload', { timeout: 30_000 }, async () => {
    const memory = serveSuspendingAgent(suspend =>
      suspend(
        {
          type: 'code-mode-suspended',
          checkpoint: 'ckpt-1',
          call: { key: 'k2', tool: 'linear.save_issue' },
          toolCalls: [
            { key: 'k1', tool: 'linear.get_issue', status: 'success', input: { id: 'COR-1683' }, durationMs: 12 },
          ],
        },
        { requireToolApproval: { toolName: 'linear.save_issue', args: { title: 'x' } } },
      ),
    );
    const live = renderChat();
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));

    await openCard();
    await waitFor(
      () =>
        expect(rowStates()).toEqual([
          ['linear.get_issue', 'success'],
          ['linear.save_issue', 'suspended'],
        ]),
      TURN,
    );
    expect(screen.getByRole('button', { name: /approve/i })).toBeTruthy();

    const stored = await storedThread(memory);
    live.unmount();
    renderChat(stored);

    // The progress events are gone: the stored approval record holds the calls made so far.
    await openCard();
    expect(rowStates()).toEqual([
      ['linear.get_issue', 'success'],
      ['linear.save_issue', 'suspended'],
    ]);
    expect(screen.getAllByTestId('code-mode-call').at(-1)?.textContent).toContain('[title=x]');
    expect(screen.getByRole('button', { name: /approve/i })).toBeTruthy();
  });
});

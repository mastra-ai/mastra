// @vitest-environment jsdom
import '@/test/inert-resize-observer';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import type { StreamParams } from '@mastra/client-js';
import { Agent } from '@mastra/core/agent';
import { createTool } from '@mastra/core/tools';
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
const AGENT_ID = 'code-mode';
const TURN = { timeout: 10_000 };
const PROGRAM = [
  'const comments = await tools["linear.list_comments"]({ issueId: "COR-1683" });',
  'console.log("fetched " + comments.length);',
  'try { await tools["linear.get_issue"]({ id: "COR-1683" }); } catch (error) {}',
  'return comments.length;',
].join('\n');

afterEach(cleanup);

type StreamBody = Omit<StreamParams, 'requestContext'>;

/** A one-shot latch the test opens to let a nested tool finish. */
const latch = () => {
  let open: () => void = () => {};
  const opened = new Promise<void>(resolve => {
    open = resolve;
  });
  return { opened, open };
};

/** A model that calls the Code Mode tool once with the program, then answers. */
function modelRunning(toolName: string) {
  let calls = 0;
  return new MockLanguageModelV2({
    doStream: async () => {
      calls++;
      const finish = (finishReason: 'tool-calls' | 'stop') => ({
        type: 'finish' as const,
        finishReason,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      });
      return {
        stream: convertArrayToReadableStream(
          calls === 1
            ? [
                { type: 'stream-start' as const, warnings: [] },
                {
                  type: 'tool-call' as const,
                  toolCallId: 'call-1',
                  toolName,
                  input: JSON.stringify({ code: PROGRAM }),
                },
                finish('tool-calls'),
              ]
            : [
                { type: 'stream-start' as const, warnings: [] },
                { type: 'text-start' as const, id: 't' },
                { type: 'text-delta' as const, id: 't', delta: 'There are 2 comments.' },
                { type: 'text-end' as const, id: 't' },
                finish('stop'),
              ],
        ),
        rawCall: { rawPrompt: [], rawSettings: {} },
      };
    },
  });
}

/**
 * Serves an agent with the real `@mastra/psychoscript` tool over two nested tools that wait on
 * latches, so the test can look at the card while the program runs.
 */
function serveCodeModeAgent() {
  const comments = latch();
  const issue = latch();
  const execute = createPsychoscriptTool({
    tools: {
      'linear.list_comments': createTool({
        id: 'linear.list_comments',
        description: 'List the comments on an issue',
        inputSchema: z.object({ issueId: z.string() }),
        // What the model would see; the row keeps the raw output.
        toModelOutput: () => ({ type: 'text', value: 'MODEL VIEW' }),
        execute: async () => {
          await comments.opened;
          return [{ id: 'c1' }, { id: 'c2' }];
        },
      }),
      'linear.get_issue': createTool({
        id: 'linear.get_issue',
        description: 'Get an issue',
        inputSchema: z.object({ id: z.string() }),
        execute: async () => {
          await issue.opened;
          throw new Error('Issue not found');
        },
      }),
    },
  });
  const agent = new Agent({
    id: AGENT_ID,
    name: AGENT_ID,
    instructions: 'Use code.',
    model: modelRunning('execute'),
    tools: { execute },
  });

  server.use(
    http.get(`${BASE_URL}/api/mcp/v0/servers`, () => HttpResponse.json({ servers: [], totalCount: 0 })),
    http.post(`${BASE_URL}/api/agents/${AGENT_ID}/stream`, async ({ request }) => {
      const body = (await request.json()) as StreamBody;
      const stream = await agent.stream(body.messages);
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
  return { comments, issue };
}

function Transcript() {
  const messages = useChatMessages();
  const send = useChatSend();
  return (
    <>
      <button onClick={() => void send({ message: 'How many comments on COR-1683?' })}>Ask</button>
      {messages.map(message => (
        <MessageRow key={message.id} message={message} />
      ))}
    </>
  );
}

function renderChat() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MastraReactProvider baseUrl={BASE_URL}>
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <ChatProvider agentId={AGENT_ID} threadId="thread-1" supportsMemory={false}>
            <Transcript />
          </ChatProvider>
        </MemoryRouter>
      </QueryClientProvider>
    </MastraReactProvider>,
  );
}

const rows = () => within(screen.getByTestId('code-mode-calls')).getAllByTestId('code-mode-call');
const statuses = () => rows().map(row => row.getAttribute('data-call-status'));

// @mastra/psychoscript refuses to build its tool on Node older than 24.
describe.skipIf(Number(process.versions.node.split('.')[0]) < 24)('a @mastra/psychoscript call in Studio chat', () => {
  it('shows each nested call as a row while the program runs and after it finishes', { timeout: 30_000 }, async () => {
    const { comments, issue } = serveCodeModeAgent();
    renderChat();

    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));

    // Running: the card is the Code Mode card, not the generic one, and draws the progress so far.
    const card = await screen.findByTestId('code-mode-badge', undefined, TURN);
    fireEvent.click(within(card).getByRole('button', { name: /execute/ }));
    await waitFor(() => expect(statuses()).toEqual(['running']), TURN);
    expect(rows()[0]?.textContent).toContain('linear.list_comments');
    expect(rows()[0]?.textContent).toContain('[issueId=COR-1683]');

    // The second event for a key updates its row; a new key adds one; logs show while it runs.
    comments.open();
    await waitFor(() => expect(statuses()).toEqual(['success', 'running']), TURN);
    // The program sees what toModelOutput makes of the result ('MODEL VIEW'), as the model would.
    expect(screen.getByTestId('code-mode-logs').textContent).toContain('fetched 10');

    // Finished: the rows come from the result's toolCalls, next to the result.
    issue.open();
    await screen.findByText('There are 2 comments.', undefined, TURN);
    await waitFor(() => expect(screen.getByTestId('code-mode-result')).toBeTruthy(), TURN);
    expect(statuses()).toEqual(['success', 'error']);

    // A row expands to its input and its raw output, not what the tool's toModelOutput shows the model.
    const [listed, failed] = rows();
    if (!listed || !failed) throw new Error('expected two call rows');
    fireEvent.click(within(listed).getByRole('button', { name: /linear\.list_comments/ }));
    expect(within(listed).getByTestId('tool-result').textContent).toContain('"c2"');
    expect(within(listed).getByTestId('tool-result').textContent).not.toContain('MODEL VIEW');

    // A failed row expands to its error.
    fireEvent.click(within(failed).getByRole('button', { name: /linear\.get_issue/ }));
    expect(within(failed).getByTestId('tool-args').textContent).toContain('COR-1683');
    expect(within(failed).getByTestId('tool-result').textContent).toContain('Issue not found');
  });
});

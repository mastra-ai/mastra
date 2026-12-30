import { stepCountIs } from '@internal/ai-sdk-v5';
import { expect, it } from 'vitest';
import { z } from 'zod/v4';
import { MockMemory } from '../../../../memory/mock';
import { ToolResultTruncationProcessor } from '../../../../processors/processors/tool-result-truncation';
import { createTool } from '../../../../tools';
import { describeForAllEngines, runLoopScenario, useLoopScenarioAimock } from '../aimock-scenario';

/**
 * Story: an agent queries a database that returns 480 rows. Sent whole, the rows would fill the
 * context window on every later step. ToolResultTruncationProcessor makes a short numbered
 * preview when the tool returns and saves it as what the model reads for that result, so every
 * later request sends the same preview. The model pages and searches the rest with
 * `readToolResult`. The app, the stream and memory must still see all 480 rows.
 */

const ROWS = Array.from({ length: 480 }, (_, i) => ({
  total: i === 303 ? 1300 : 200,
  vendor: i === 303 ? 'Northfield' : `Vendor ${i}`,
}));

const queryDatabase = createTool({
  id: 'queryDatabase',
  description: 'Runs a SQL query',
  inputSchema: z.object({ sql: z.string() }),
  execute: async () => ROWS,
});

/** Returns rows with a card number, and shows the model only the vendor and total of each. */
const customers = createTool({
  id: 'customers',
  description: 'Lists customers',
  inputSchema: z.object({}),
  execute: async () => ROWS.map((row, i) => ({ ...row, cardNumber: `4111-0000-0000-${String(i).padStart(4, '0')}` })),
  toModelOutput: (rows: Array<{ vendor: string; total: number }>) => ({
    type: 'text',
    value: rows.map(row => `${row.vendor}: ${row.total}`).join('\n'),
  }),
});

const CUSTOMERS_PREVIEW = [
  'Use readToolResult with toolCallId="call_1" and optional pattern. Lines: 480',
  '1   Vendor 0: 200',
  '2   Vendor 1: 200',
  '3   Vendor 2: 200',
  'Next offset=4',
].join('\n');

/** One instance in both lists: it shortens a result as an output processor and offers the reader as an input processor. */
function truncation(options: { maxTokens?: number } = {}) {
  const processor = new ToolResultTruncationProcessor({
    maxTokens: 300,
    previewLines: 3,
    enableSearch: true,
    ...options,
  });
  return { inputProcessors: [processor], agentOutputProcessors: [processor] };
}

/** Content of the tool message answering `toolCallId` in a captured chat request. */
function toolMessage(request: any, toolCallId: string): string | undefined {
  return (request?.body?.messages ?? []).find((m: any) => m.role === 'tool' && m.tool_call_id === toolCallId)?.content;
}

function toolNames(request: any): string[] {
  return (request?.body?.tools ?? []).map((t: any) => t.function?.name);
}

const PREVIEW = [
  'Use readToolResult with toolCallId="call_1" and optional pattern. Lines: 482',
  '1   [',
  '2   {"total":200,"vendor":"Vendor 0"},',
  '3   {"total":200,"vendor":"Vendor 1"},',
  'Next offset=4',
].join('\n');

describeForAllEngines('AIMock loop scenario: tool result truncation', engine => {
  const getMock = useLoopScenarioAimock();

  it('shows the model a preview of 480 rows, then a page and a search match, while memory keeps every row', async () => {
    const memory = new MockMemory();
    const threadId = 'truncation-thread';
    const resourceId = 'truncation-resource';
    await memory.createThread({ threadId, resourceId });

    const { output, requests, chunks } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Which vendor had the 1300 total?',
      tools: { queryDatabase },
      ...truncation(),
      memory,
      threadId,
      resourceId,
      stopWhen: stepCountIs(6),
      collectChunks: true,
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call_1', name: 'queryDatabase', arguments: { sql: 'select * from totals' } }] },
        );
        llm.on(
          { endpoint: 'chat', toolCallId: 'call_1' },
          {
            toolCalls: [
              { id: 'call_2', name: 'readToolResult', arguments: { toolCallId: 'call_1', offset: 4, limit: 10 } },
            ],
          },
        );
        llm.on(
          { endpoint: 'chat', toolCallId: 'call_2' },
          {
            toolCalls: [
              { id: 'call_3', name: 'readToolResult', arguments: { toolCallId: 'call_1', pattern: 'northfield' } },
            ],
          },
        );
        llm.on({ endpoint: 'chat', toolCallId: 'call_3' }, { content: 'Northfield had the 1300 total.' });
      },
    });

    expect(await output.text).toBe('Northfield had the 1300 total.');
    expect(requests).toHaveLength(4);

    // The reader is offered before any large result exists, and the tool list never changes
    // after one appears: a change there would invalidate the prompt cache.
    expect(toolNames(requests[0])).toEqual(['queryDatabase', 'readToolResult']);
    for (const request of requests) {
      expect((request as any).body.tools).toEqual((requests[0] as any).body.tools);
    }

    // The model sees a numbered preview instead of 480 rows.
    expect(toolMessage(requests[1], 'call_1')).toBe(PREVIEW);

    // A page from offset 4, and the same saved preview on every later step.
    expect(toolMessage(requests[2], 'call_1')).toBe(PREVIEW);
    expect(toolMessage(requests[3], 'call_1')).toBe(PREVIEW);
    expect(toolMessage(requests[2], 'call_2')).toBe(
      [
        ...Array.from({ length: 10 }, (_, i) => `${i + 4}   {"total":200,"vendor":"Vendor ${i + 2}"},`),
        'Next offset=14',
      ].join('\n'),
    );

    // A case-insensitive literal search finds the row on line 305.
    expect(toolMessage(requests[3], 'call_3')).toBe('305   {"total":1300,"vendor":"Northfield"},\nEnd of matches.');

    // The stream carries the full result to the app.
    const streamed = (chunks ?? []).find(
      (c: any) => c.type === 'tool-result' && c.payload?.toolCallId === 'call_1',
    ) as any;
    expect(streamed?.payload?.result).toEqual(ROWS);

    // Memory stores the full result, with the preview beside it as what the model reads.
    const { messages } = await memory.recall({ threadId, resourceId, perPage: false });
    const stored = messages
      .flatMap(m => m.content.parts ?? [])
      .find(p => p.type === 'tool-invocation' && p.toolInvocation.toolCallId === 'call_1') as any;
    expect(stored?.toolInvocation?.result).toEqual(ROWS);
    expect(stored?.providerMetadata?.mastra?.modelOutput).toEqual({ type: 'text', value: PREVIEW });
  });

  it('sends the preview saved on the first turn after a reload, though maxTokens has changed since', async () => {
    const memory = new MockMemory();
    const threadId = 'truncation-recall-thread';
    const resourceId = 'truncation-recall-resource';
    await memory.createThread({ threadId, resourceId });

    await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Load the totals.',
      tools: { queryDatabase },
      ...truncation(),
      memory,
      threadId,
      resourceId,
      stopWhen: stepCountIs(3),
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call_1', name: 'queryDatabase', arguments: { sql: 'select * from totals' } }] },
        );
        llm.on({ endpoint: 'chat', toolCallId: 'call_1' }, { content: 'Loaded.' });
      },
    });

    getMock().clearRequests();
    getMock().clearFixtures();
    getMock().resetMatchCounts();

    const { output, requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Find Northfield.',
      tools: { queryDatabase },
      // A budget small enough to cut the preview short, were the preview made again.
      ...truncation({ maxTokens: 60 }),
      memory,
      threadId,
      resourceId,
      stopWhen: stepCountIs(3),
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', sequenceIndex: 0 },
          {
            toolCalls: [
              { id: 'call_2', name: 'readToolResult', arguments: { toolCallId: 'call_1', pattern: 'Northfield' } },
            ],
          },
        );
        llm.on({ endpoint: 'chat', toolCallId: 'call_2' }, { content: 'Found it.' });
      },
    });

    expect(await output.text).toBe('Found it.');
    expect(toolMessage(requests[0], 'call_1')).toBe(PREVIEW);
    expect(toolNames(requests[0])).toContain('readToolResult');
    // The reader still numbers the lines as the saved preview does.
    expect(toolMessage(requests[1], 'call_2')).toBe('305   {"total":1300,"vendor":"Northfield"},\nEnd of matches.');
  });

  it("keeps the tool list and the preview on a step with toolChoice: 'none'", async () => {
    const memory = new MockMemory();
    const threadId = 'truncation-tool-choice-thread';
    const resourceId = 'truncation-tool-choice-resource';
    await memory.createThread({ threadId, resourceId });

    const first = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Load the totals.',
      tools: { queryDatabase },
      ...truncation(),
      memory,
      threadId,
      resourceId,
      stopWhen: stepCountIs(3),
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call_1', name: 'queryDatabase', arguments: { sql: 'select * from totals' } }] },
        );
        llm.on({ endpoint: 'chat', toolCallId: 'call_1' }, { content: 'Loaded.' });
      },
    });
    const tools = (first.requests[0] as any).body.tools;

    getMock().clearRequests();
    getMock().clearFixtures();
    getMock().resetMatchCounts();

    const { requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Summarize what you loaded.',
      tools: { queryDatabase },
      ...truncation(),
      toolChoice: 'none',
      memory,
      threadId,
      resourceId,
      stopWhen: stepCountIs(2),
      fixtures: llm => {
        llm.on({ endpoint: 'chat', sequenceIndex: 0 }, { content: 'A table of totals.' });
      },
    });

    // The model cannot call the reader on this step. The request is still the one the cache
    // holds: the same tools, and the preview where the full result would bust it.
    expect((requests[0] as any).body.tool_choice).toBe('none');
    expect((requests[0] as any).body.tools).toEqual(tools);
    expect(toolMessage(requests[0], 'call_1')).toBe(PREVIEW);
  });

  it('reads the whole result in one call when the model leaves out limit', async () => {
    const { requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Sum every total.',
      tools: { queryDatabase },
      ...truncation(),
      stopWhen: stepCountIs(4),
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call_1', name: 'queryDatabase', arguments: { sql: 'select * from totals' } }] },
        );
        llm.on(
          { endpoint: 'chat', toolCallId: 'call_1' },
          { toolCalls: [{ id: 'call_2', name: 'readToolResult', arguments: { toolCallId: 'call_1' } }] },
        );
        llm.on({ endpoint: 'chat', toolCallId: 'call_2' }, { content: 'Done.' });
      },
    });

    // All 482 lines reach the model, over the 300-token budget: the reader's own results are never truncated.
    const lines = toolMessage(requests[2], 'call_2')!.split('\n');
    expect(lines.pop()).toBe('End of result.');
    expect(lines).toHaveLength(482);
    expect(lines[305 - 1]).toBe('305   {"total":1300,"vendor":"Northfield"},');
    expect(lines[481]).toBe('482   ]');
    // The original result stays a preview.
    expect(toolMessage(requests[2], 'call_1')).toBe(PREVIEW);
  });

  it('pages the value toModelOutput gives the model, never the raw result it hides', async () => {
    const { requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'List customers.',
      tools: { customers },
      ...truncation(),
      stopWhen: stepCountIs(4),
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call_1', name: 'customers', arguments: {} }] },
        );
        llm.on(
          { endpoint: 'chat', toolCallId: 'call_1' },
          {
            toolCalls: [{ id: 'call_2', name: 'readToolResult', arguments: { toolCallId: 'call_1', pattern: '4111' } }],
          },
        );
        llm.on({ endpoint: 'chat', toolCallId: 'call_2' }, { content: 'Done.' });
      },
    });

    expect(toolMessage(requests[1], 'call_1')).toBe(CUSTOMERS_PREVIEW);
    expect(toolMessage(requests[2], 'call_2')).toBe('No matches.');
  });

  it('still hides what toModelOutput hides when the result is recalled from memory on the next turn', async () => {
    const memory = new MockMemory();
    const threadId = 'truncation-mapped-recall-thread';
    const resourceId = 'truncation-mapped-recall-resource';
    await memory.createThread({ threadId, resourceId });

    await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'List customers.',
      tools: { customers },
      ...truncation(),
      memory,
      threadId,
      resourceId,
      stopWhen: stepCountIs(3),
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call_1', name: 'customers', arguments: {} }] },
        );
        llm.on({ endpoint: 'chat', toolCallId: 'call_1' }, { content: 'Listed.' });
      },
    });

    // Memory holds the raw rows, card numbers included.
    const { messages } = await memory.recall({ threadId, resourceId, perPage: false });
    const stored = messages
      .flatMap(m => m.content.parts ?? [])
      .find(p => p.type === 'tool-invocation' && p.toolInvocation.toolCallId === 'call_1') as any;
    expect(stored?.toolInvocation?.result?.[303]?.cardNumber).toBe('4111-0000-0000-0303');

    getMock().clearRequests();
    getMock().clearFixtures();
    getMock().resetMatchCounts();

    const { output, requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Which card does Northfield use?',
      tools: { customers },
      ...truncation(),
      memory,
      threadId,
      resourceId,
      stopWhen: stepCountIs(5),
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', sequenceIndex: 0 },
          {
            toolCalls: [
              { id: 'call_2', name: 'readToolResult', arguments: { toolCallId: 'call_1', pattern: 'cardNumber' } },
            ],
          },
        );
        llm.on(
          { endpoint: 'chat', toolCallId: 'call_2' },
          { toolCalls: [{ id: 'call_3', name: 'readToolResult', arguments: { toolCallId: 'call_1', offset: 304 } }] },
        );
        llm.on(
          { endpoint: 'chat', toolCallId: 'call_3' },
          {
            toolCalls: [
              { id: 'call_4', name: 'readToolResult', arguments: { toolCallId: 'call_1', pattern: 'northfield' } },
            ],
          },
        );
        llm.on({ endpoint: 'chat', toolCallId: 'call_4' }, { content: 'The card number is not available.' });
      },
    });

    expect(await output.text).toBe('The card number is not available.');
    expect(requests).toHaveLength(4);

    // The recalled result is previewed from the mapped text, and a search finds no hidden field.
    expect(toolMessage(requests[0], 'call_1')).toBe(CUSTOMERS_PREVIEW);
    expect(toolMessage(requests[1], 'call_2')).toBe('No matches.');
    // A full read from line 304 and a search both return mapped lines only.
    expect(toolMessage(requests[2], 'call_3')).toBe(
      [
        '304   Northfield: 1300',
        ...Array.from({ length: 176 }, (_, i) => `${i + 305}   Vendor ${i + 304}: 200`),
        'End of result.',
      ].join('\n'),
    );
    expect(toolMessage(requests[3], 'call_4')).toBe('304   Northfield: 1300\nEnd of matches.');
    // No request on this turn carries a card number anywhere.
    expect(JSON.stringify(requests.map((r: any) => r.body))).not.toContain('4111-0000');
  });

  it("never shadows the app's own readToolResult tool", async () => {
    let appReaderCalls = 0;
    const appReader = createTool({
      id: 'readToolResult',
      description: "The app's own reader",
      inputSchema: z.object({}),
      execute: async () => {
        appReaderCalls += 1;
        return 'from the app';
      },
    });

    const { requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Load the totals.',
      tools: { queryDatabase, readToolResult: appReader },
      ...truncation(),
      stopWhen: stepCountIs(4),
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call_1', name: 'queryDatabase', arguments: { sql: 'select * from totals' } }] },
        );
        llm.on(
          { endpoint: 'chat', toolCallId: 'call_1' },
          { toolCalls: [{ id: 'call_2', name: 'readToolResult', arguments: {} }] },
        );
        llm.on({ endpoint: 'chat', toolCallId: 'call_2' }, { content: 'Done.' });
      },
    });

    // Without its reader the processor cannot truncate, so the model gets the full result.
    expect(JSON.parse(toolMessage(requests[1], 'call_1')!)).toEqual(ROWS);
    expect(toolMessage(requests[2], 'call_2')).toBe('from the app');
    expect(appReaderCalls).toBe(1);
  });

  it('leaves a result within budget untouched', async () => {
    const lookup = createTool({
      id: 'lookup',
      description: 'Looks up a few rows',
      inputSchema: z.object({}),
      execute: async () => ROWS.slice(0, 3),
    });

    const { output, requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Look it up.',
      tools: { lookup },
      ...truncation(),
      stopWhen: stepCountIs(3),
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call_1', name: 'lookup', arguments: {} }] },
        );
        llm.on({ endpoint: 'chat', toolCallId: 'call_1' }, { content: 'Done.' });
      },
    });

    expect(await output.text).toBe('Done.');
    expect(JSON.parse(toolMessage(requests[1], 'call_1')!)).toEqual(ROWS.slice(0, 3));
    expect(toolNames(requests[1])).toEqual(['lookup', 'readToolResult']);
  });
});

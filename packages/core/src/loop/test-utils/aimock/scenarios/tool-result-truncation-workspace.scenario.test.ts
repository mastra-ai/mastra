import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { stepCountIs } from '@internal/ai-sdk-v5';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { MockMemory } from '../../../../memory/mock';
import { RequestContext } from '../../../../request-context';
import { ToolResultTruncationProcessor } from '../../../../processors/processors/tool-result-truncation';
import { createTool } from '../../../../tools';
import { LocalFilesystem } from '../../../../workspace/filesystem';
import { Workspace } from '../../../../workspace/workspace';
import { describeForAllEngines, runLoopScenario, useLoopScenarioAimock } from '../aimock-scenario';

/**
 * Story: an agent with a workspace queries a database that returns 480 rows. With
 * `storage: 'workspace'`, ToolResultTruncationProcessor writes the rows to a file in the
 * workspace and sends the model a short preview that names the file. The model reads and
 * searches the file with the workspace tools it already has: no `readToolResult` tool is added.
 * The app, the stream and memory must still see all 480 rows.
 */

const ROWS = Array.from({ length: 480 }, (_, i) => ({
  total: i === 303 ? 1300 : 200,
  vendor: i === 303 ? 'Northfield' : `Vendor ${i}`,
}));

/** The rows as the processor lays them out in the file: one record a line. */
const ROWS_FILE = ['[', ...ROWS.map((row, i) => JSON.stringify(row) + (i < ROWS.length - 1 ? ',' : '')), ']'].join(
  '\n',
);

/** Path of the file a result is written to: the tool's name and a hash of the content. */
function resultPath(toolName: string, content: string): string {
  return `tool-results/${toolName}-${createHash('sha256').update(content).digest('hex').slice(0, 12)}.txt`;
}

const ROWS_PATH = resultPath('queryDatabase', ROWS_FILE);

const ROWS_PREVIEW = [
  `Full result saved to ${ROWS_PATH}. Lines: 482`,
  'Read it with mastra_workspace_read_file (path, offset, limit) or search it with mastra_workspace_grep.',
  '     1→[',
  '     2→{"total":200,"vendor":"Vendor 0"},',
  '     3→{"total":200,"vendor":"Vendor 1"},',
].join('\n');

/** The preview of the same rows when they stay in memory and the model reads them with `readToolResult`. */
const IN_MEMORY_PREVIEW = [
  'Use readToolResult with toolCallId="call_1" and optional pattern. Lines: 482',
  '1   [',
  '2   {"total":200,"vendor":"Vendor 0"},',
  '3   {"total":200,"vendor":"Vendor 1"},',
  'Next offset=4',
].join('\n');

const queryDatabase = createTool({
  id: 'queryDatabase',
  description: 'Runs a SQL query',
  inputSchema: z.object({ sql: z.string() }),
  execute: async () => ROWS,
});

/** A log that is one 50,000-character line: more than the workspace read tool returns in one call. */
const LOG = 'word '.repeat(10000) + 'TAIL';

/** The log as it is written to the file: wrapped at 600 characters, so the read tool can return every line whole. */
const LOG_FILE = (LOG.match(/[^]{1,600}/g) ?? []).join('\n');
const LOG_PATH = resultPath('readLog', LOG_FILE);

const readLog = createTool({
  id: 'readLog',
  description: 'Reads the server log',
  inputSchema: z.object({}),
  execute: async () => LOG,
});

/**
 * One instance in both lists: it writes the file as an output processor, and as an input
 * processor it tells that hook which tools the model can call. Writes to the workspace unless a
 * test names another `storage`. `undefined` is the processor's default.
 */
function truncation(...storage: ['auto' | undefined] | []) {
  const processor = new ToolResultTruncationProcessor({
    maxTokens: 300,
    previewLines: 3,
    storage: storage.length === 0 ? 'workspace' : storage[0],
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

describeForAllEngines('AIMock loop scenario: tool result truncation to a workspace file', engine => {
  const getMock = useLoopScenarioAimock();
  let tempDir: string;
  let workspace: Workspace<LocalFilesystem>;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aimock-truncation-workspace-'));
    workspace = new Workspace({ filesystem: new LocalFilesystem({ basePath: tempDir }) });
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  const onDisk = (file: string) => fs.readFile(path.join(tempDir, file), 'utf8');

  it('writes 480 rows to a workspace file the model reads and searches with its file tools, while memory keeps every row', async () => {
    const memory = new MockMemory();
    const threadId = 'truncation-workspace-thread';
    const resourceId = 'truncation-workspace-resource';
    await memory.createThread({ threadId, resourceId });

    const { output, requests, chunks } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Which vendor had the 1300 total?',
      tools: { queryDatabase },
      workspace,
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
              {
                id: 'call_2',
                name: 'mastra_workspace_read_file',
                arguments: { path: ROWS_PATH, offset: 280, limit: 60 },
              },
            ],
          },
        );
        llm.on(
          { endpoint: 'chat', toolCallId: 'call_2' },
          {
            toolCalls: [
              { id: 'call_3', name: 'mastra_workspace_grep', arguments: { pattern: 'Northfield', path: ROWS_PATH } },
            ],
          },
        );
        llm.on({ endpoint: 'chat', toolCallId: 'call_3' }, { content: 'Northfield had the 1300 total.' });
      },
    });

    expect(await output.text).toBe('Northfield had the 1300 total.');
    expect(requests).toHaveLength(4);

    // The model sees a preview that names the file, and gets no extra reader tool.
    expect(toolMessage(requests[1], 'call_1')).toBe(ROWS_PREVIEW);
    expect(toolNames(requests[1])).toContain('mastra_workspace_read_file');
    expect(toolNames(requests[1])).not.toContain('readToolResult');

    // The file holds every row, one a line.
    expect(await onDisk(ROWS_PATH)).toBe(ROWS_FILE);

    // The model reads 60 lines of it. That page is over the 300-token budget, and is sent as read:
    // what the model reads back from a result file is not written to another file.
    const page = toolMessage(requests[2], 'call_2')!;
    expect(page).toContain('305→{"total":1300,"vendor":"Northfield"},');
    expect(page).toContain('339→{"total":200,"vendor":"Vendor 337"},');
    expect(page).not.toContain('Full result saved to');
    // The preview is the same on every step: the prompt keeps its cacheable prefix.
    expect(toolMessage(requests[2], 'call_1')).toBe(ROWS_PREVIEW);

    // A search of the file finds the row.
    expect(toolMessage(requests[3], 'call_3')).toContain('{"total":1300,"vendor":"Northfield"}');

    // One result, one file.
    expect(await fs.readdir(path.join(tempDir, 'tool-results'))).toHaveLength(1);

    // The stream carries the full result to the app.
    const streamed = (chunks ?? []).find(
      (c: any) => c.type === 'tool-result' && c.payload?.toolCallId === 'call_1',
    ) as any;
    expect(streamed?.payload?.result).toEqual(ROWS);

    // Memory stores the full result, not the preview.
    const { messages } = await memory.recall({ threadId, resourceId, perPage: false });
    const stored = messages
      .flatMap(m => m.content.parts ?? [])
      .find(p => p.type === 'tool-invocation' && p.toolInvocation.toolCallId === 'call_1') as any;
    expect(stored?.toolInvocation?.result).toEqual(ROWS);
  });

  it('writes the file again on the next turn when the workspace lost it', async () => {
    const memory = new MockMemory();
    const threadId = 'truncation-workspace-recall-thread';
    const resourceId = 'truncation-workspace-recall-resource';
    await memory.createThread({ threadId, resourceId });

    await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Load the totals.',
      tools: { queryDatabase },
      workspace,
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

    // A sandbox that does not outlive the turn takes its files with it.
    await fs.rm(path.join(tempDir, 'tool-results'), { recursive: true });

    getMock().clearRequests();
    getMock().clearFixtures();
    getMock().resetMatchCounts();

    const { output, requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Find Northfield.',
      tools: { queryDatabase },
      workspace,
      ...truncation(),
      memory,
      threadId,
      resourceId,
      stopWhen: stepCountIs(3),
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', sequenceIndex: 0 },
          {
            toolCalls: [
              {
                id: 'call_2',
                name: 'mastra_workspace_read_file',
                arguments: { path: ROWS_PATH, offset: 305, limit: 1 },
              },
            ],
          },
        );
        llm.on({ endpoint: 'chat', toolCallId: 'call_2' }, { content: 'Found it.' });
      },
    });

    expect(await output.text).toBe('Found it.');
    // The result recalled from memory is previewed again, and its file is back for the model to read.
    expect(toolMessage(requests[0], 'call_1')).toBe(ROWS_PREVIEW);
    expect(await onDisk(ROWS_PATH)).toBe(ROWS_FILE);
    expect(toolMessage(requests[1], 'call_2')).toContain('305→{"total":1300,"vendor":"Northfield"},');
  });

  it('writes the value toModelOutput gives the model, never the raw result it hides', async () => {
    const customers = createTool({
      id: 'customers',
      description: 'Lists customers',
      inputSchema: z.object({}),
      execute: async () =>
        ROWS.map((row, i) => ({ ...row, cardNumber: `4111-0000-0000-${String(i).padStart(4, '0')}` })),
      toModelOutput: (rows: Array<{ vendor: string; total: number }>) => ({
        type: 'text',
        value: rows.map(row => `${row.vendor}: ${row.total}`).join('\n'),
      }),
    });
    const mapped = ROWS.map(row => `${row.vendor}: ${row.total}`).join('\n');
    const mappedPath = resultPath('customers', mapped);

    const { requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'List customers.',
      tools: { customers },
      workspace,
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
            toolCalls: [
              { id: 'call_2', name: 'mastra_workspace_grep', arguments: { pattern: 'cardNumber', path: mappedPath } },
            ],
          },
        );
        llm.on({ endpoint: 'chat', toolCallId: 'call_2' }, { content: 'Done.' });
      },
    });

    expect(toolMessage(requests[1], 'call_1')).toBe(
      [
        `Full result saved to ${mappedPath}. Lines: 480`,
        'Read it with mastra_workspace_read_file (path, offset, limit) or search it with mastra_workspace_grep.',
        '     1→Vendor 0: 200',
        '     2→Vendor 1: 200',
        '     3→Vendor 2: 200',
      ].join('\n'),
    );
    // Neither the file nor any request carries a card number.
    expect(await onDisk(mappedPath)).toBe(mapped);
    expect(toolMessage(requests[2], 'call_2')).not.toContain('4111');
    expect(JSON.stringify(requests.map((r: any) => r.body))).not.toContain('4111-0000');
  });

  it("falls back to the in-memory reader with storage: 'auto' when the workspace read tool is turned off", async () => {
    const noReadTool = new Workspace({
      filesystem: new LocalFilesystem({ basePath: tempDir }),
      tools: { mastra_workspace_read_file: { enabled: false } },
    });

    const { requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Find Northfield.',
      tools: { queryDatabase },
      workspace: noReadTool,
      ...truncation('auto'),
      stopWhen: stepCountIs(4),
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call_1', name: 'queryDatabase', arguments: { sql: 'select * from totals' } }] },
        );
        llm.on(
          { endpoint: 'chat', toolCallId: 'call_1' },
          {
            toolCalls: [
              { id: 'call_2', name: 'readToolResult', arguments: { toolCallId: 'call_1', pattern: 'northfield' } },
            ],
          },
        );
        llm.on({ endpoint: 'chat', toolCallId: 'call_2' }, { content: 'Done.' });
      },
    });

    // The model could not open a file, so it gets the reader tool and no file is written.
    expect(toolNames(requests[1])).not.toContain('mastra_workspace_read_file');
    expect(toolNames(requests[1])).toContain('readToolResult');
    expect(toolMessage(requests[1], 'call_1')).toBe(IN_MEMORY_PREVIEW);
    expect(toolMessage(requests[2], 'call_2')).toBe('305   {"total":1300,"vendor":"Northfield"},\nEnd of matches.');
    await expect(fs.readdir(path.join(tempDir, 'tool-results'))).rejects.toThrow();
  });

  it('keeps results in memory by default, though the agent has a workspace', async () => {
    const { requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Load the totals.',
      tools: { queryDatabase },
      workspace,
      ...truncation(undefined),
      stopWhen: stepCountIs(3),
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call_1', name: 'queryDatabase', arguments: { sql: 'select * from totals' } }] },
        );
        llm.on({ endpoint: 'chat', toolCallId: 'call_1' }, { content: 'Done.' });
      },
    });

    expect(toolNames(requests[1])).toContain('readToolResult');
    expect(toolMessage(requests[1], 'call_1')).toBe(IN_MEMORY_PREVIEW);
    await expect(fs.readdir(path.join(tempDir, 'tool-results'))).rejects.toThrow();
  });

  it("writes the file with storage: 'auto' when the agent has a workspace", async () => {
    const { requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Load the totals.',
      tools: { queryDatabase },
      workspace,
      ...truncation('auto'),
      stopWhen: stepCountIs(3),
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call_1', name: 'queryDatabase', arguments: { sql: 'select * from totals' } }] },
        );
        llm.on({ endpoint: 'chat', toolCallId: 'call_1' }, { content: 'Done.' });
      },
    });

    // With 'auto' a later result may have to stay in memory, so the reader is offered on every
    // step. The tool list is the same before and after the large result.
    expect(toolNames(requests[0])).toContain('readToolResult');
    expect((requests[1] as any).body.tools).toEqual((requests[0] as any).body.tools);
    expect(toolMessage(requests[1], 'call_1')).toBe(ROWS_PREVIEW);
    expect(await onDisk(ROWS_PATH)).toBe(ROWS_FILE);
  });

  it("writes each user's result to that user's own filesystem when the workspace picks one per request", async () => {
    // The setup the docs give for separate storage per user: the workspace has no fixed filesystem.
    const perUser = new Workspace({
      filesystem: ({ requestContext }) =>
        new LocalFilesystem({ basePath: path.join(tempDir, requestContext.get('user-id') as string) }),
    });
    const filesOf = (user: string) => fs.readdir(path.join(tempDir, user, 'tool-results')).catch(() => [] as string[]);

    const runAs = (user: string) =>
      runLoopScenario({
        engine,
        llm: getMock(),
        prompt: 'Find Northfield.',
        tools: { queryDatabase },
        workspace: perUser,
        requestContext: new RequestContext([['user-id', user]]),
        ...truncation(),
        stopWhen: stepCountIs(4),
        fixtures: llm => {
          llm.on(
            { endpoint: 'chat', hasToolResult: false },
            { toolCalls: [{ id: 'call_1', name: 'queryDatabase', arguments: { sql: 'select * from totals' } }] },
          );
          llm.on(
            { endpoint: 'chat', toolCallId: 'call_1' },
            {
              toolCalls: [
                {
                  id: 'call_2',
                  name: 'mastra_workspace_read_file',
                  arguments: { path: ROWS_PATH, offset: 305, limit: 1 },
                },
              ],
            },
          );
          llm.on({ endpoint: 'chat', toolCallId: 'call_2' }, { content: 'Northfield.' });
        },
      });

    const ada = await runAs('ada');

    // The file is in ada's filesystem only, and the read tool finds it there.
    expect(toolMessage(ada.requests[1], 'call_1')).toBe(ROWS_PREVIEW);
    expect(toolMessage(ada.requests[2], 'call_2')).toContain('305→{"total":1300,"vendor":"Northfield"},');
    expect(await filesOf('ada')).toHaveLength(1);
    expect(await filesOf('grace')).toEqual([]);

    await runAs('grace');
    expect(await filesOf('grace')).toHaveLength(1);
    expect(await filesOf('ada')).toHaveLength(1);
  });

  it('wraps a one-line result in the file so the model can read its end with the workspace read tool', async () => {
    const { requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'How does the log end?',
      tools: { readLog },
      workspace,
      ...truncation(),
      stopWhen: stepCountIs(4),
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call_1', name: 'readLog', arguments: {} }] },
        );
        llm.on(
          { endpoint: 'chat', toolCallId: 'call_1' },
          {
            toolCalls: [
              { id: 'call_2', name: 'mastra_workspace_read_file', arguments: { path: LOG_PATH, offset: 84, limit: 1 } },
            ],
          },
        );
        llm.on({ endpoint: 'chat', toolCallId: 'call_2' }, { content: 'It ends with TAIL.' });
      },
    });

    expect(toolMessage(requests[1], 'call_1')).toMatch(
      new RegExp(`^Full result saved to ${LOG_PATH.replace('.', '\\.')}\\. Lines: 84\\n`),
    );
    expect(toolMessage(requests[1], 'call_1')).toContain(
      'Long lines are split in the file: search for one word at a time.',
    );
    expect(await onDisk(LOG_PATH)).toBe(LOG_FILE);
    // The last line comes back whole, with no cut by the read tool.
    const lastLine = toolMessage(requests[2], 'call_2')!;
    expect(lastLine).toContain(`    84→${'word '.repeat(40)}TAIL`);
    expect(lastLine).not.toContain('output truncated');
  });

  it('leaves a result within budget untouched and writes no file', async () => {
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
      workspace,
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
    await expect(fs.readdir(path.join(tempDir, 'tool-results'))).rejects.toThrow();
  });
});

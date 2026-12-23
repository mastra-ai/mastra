import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { LanguageModelV2Prompt, LanguageModelV2ToolResultOutput } from '@ai-sdk/provider-v5';
import { estimateTokenCount } from 'tokenx';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MastraDBMessage } from '../../agent/message-list';
import { RequestContext } from '../../request-context';
import { LocalFilesystem } from '../../workspace/filesystem';
import { Workspace } from '../../workspace/workspace';
import type { AnyWorkspace } from '../../workspace/workspace';
import type { ProcessInputStepArgs, ProcessLLMRequestArgs } from '../index';
import { ToolResultTruncationProcessor } from './tool-result-truncation';
import type { ToolResultTruncationProcessorOptions } from './tool-result-truncation';

/**
 * The scenario suites (`tool-result-truncation.scenario.test.ts` and
 * `tool-result-truncation-workspace.scenario.test.ts`) cover the processor inside a real agent
 * loop. These cases cover the line layout and paging edge cases a model can hit, and where the
 * rest of a result goes for each kind of workspace.
 */

type Reader = { execute: (input: Record<string, unknown>, context: unknown) => Promise<string> };

function storedResult(result: unknown): MastraDBMessage {
  return {
    id: 'msg-1',
    role: 'assistant',
    createdAt: new Date(),
    content: {
      format: 2,
      parts: [
        {
          type: 'tool-invocation',
          toolInvocation: { state: 'result', toolCallId: 'call_1', toolName: 'fetch', args: {}, result },
        },
      ],
    },
  };
}

/** Runs one step: the input-step hook, then the request hook on a prompt holding `output`. */
async function runStep(
  options: ToolResultTruncationProcessorOptions,
  output: LanguageModelV2ToolResultOutput,
  step: { activeTools?: string[]; toolChoice?: ProcessInputStepArgs['toolChoice'] } = {},
) {
  const processor = new ToolResultTruncationProcessor(options);
  const state: Record<string, unknown> = {};
  const stepResult = await processor.processInputStep({
    messages: [storedResult(output.value)],
    tools: { fetch: {} },
    activeTools: step.activeTools,
    toolChoice: step.toolChoice,
    state,
  } as unknown as ProcessInputStepArgs);
  const tools = stepResult?.tools;
  const prompt: LanguageModelV2Prompt = [
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call_1', toolName: 'fetch', output }] },
  ];
  const request = await processor.processLLMRequest({
    prompt,
    tools,
    activeTools: stepResult?.activeTools,
    state,
  } as unknown as ProcessLLMRequestArgs);
  const sent = request && 'prompt' in request ? request.prompt! : prompt;
  const part = (sent[0]!.content as Array<{ output: LanguageModelV2ToolResultOutput }>)[0]!;
  const reader = tools?.readToolResult as Reader | undefined;
  return {
    tools,
    output: part.output,
    read: (input: Record<string, unknown>) => reader!.execute({ toolCallId: 'call_1', ...input }, undefined),
  };
}

const lineNumber = (line: string) => Number(/^(\d+)/.exec(line)![1]);
const lineText = (line: string) => line.replace(/^\d+[+ ] {2}/, '');

/**
 * Pages through a whole result with `limit`, as a model would: each page starts where the last
 * one ended. Returns the pages and the result's lines with soft wraps joined back together.
 */
async function pageThrough(read: (input: Record<string, unknown>) => Promise<string>) {
  const pages: string[] = [];
  const logical: string[] = [];
  let offset = 1;
  for (;;) {
    const page = await read({ offset, limit: 200 });
    pages.push(page);
    const lines = page.split('\n');
    const footer = lines.pop()!;
    // Every page must make progress.
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(lineNumber(line)).toBe(offset++);
      if (/^\d+\+/.test(line)) logical[logical.length - 1] += lineText(line);
      else logical.push(lineText(line));
    }
    if (footer === 'End of result.') return { pages, logical };
    expect(footer).toBe(`Next offset=${offset}`);
  }
}

describe('ToolResultTruncationProcessor', () => {
  it('lets the model page a long log back exactly, with no page over budget', async () => {
    // Long lines, emoji that land on wrap boundaries, blank lines and CRLF endings.
    const original = Array.from({ length: 60 }, (_, i) =>
      i % 7 === 0 ? '' : `${i}: ${'🙂 status ok, '.repeat(i % 3 === 0 ? 40 : 2)}end`,
    ).join('\r\n');
    const maxTokens = 120;
    const { output, read } = await runStep({ maxTokens, previewLines: 2 }, { type: 'text', value: original });
    expect(output.type).toBe('text');

    const { pages, logical } = await pageThrough(read);
    for (const page of pages) {
      expect(estimateTokenCount(page)).toBeLessThanOrEqual(maxTokens);
      // A wrap must never split an emoji into lone surrogates the provider cannot encode.
      expect(page.isWellFormed()).toBe(true);
    }
    expect(logical.join('\r\n')).toBe(original);
  });

  it('reads every remaining line in one call when limit is left out, past the token budget', async () => {
    const original = Array.from({ length: 300 }, (_, i) => `row ${i}: ${'value '.repeat(i % 5 === 0 ? 120 : 3)}`).join(
      '\n',
    );
    const maxTokens = 120;
    const { read } = await runStep({ maxTokens }, { type: 'text', value: original });

    const all = await read({});
    expect(estimateTokenCount(all)).toBeGreaterThan(maxTokens);
    const lines = all.split('\n');
    expect(lines.pop()).toBe('End of result.');
    const logical: string[] = [];
    for (const line of lines) {
      if (/^\d+\+/.test(line)) logical[logical.length - 1] += lineText(line);
      else logical.push(lineText(line));
    }
    expect(logical.join('\n')).toBe(original);

    // From an offset, and with a pattern: every match, no cap.
    const fromOffset = (await read({ offset: 299 })).split('\n');
    expect(fromOffset.pop()).toBe('End of result.');
    expect(fromOffset.map(lineNumber)).toEqual(lines.map(lineNumber).filter(n => n >= 299));
    const matches = (await read({ pattern: 'row 2' })).split('\n');
    expect(matches.pop()).toBe('End of matches.');
    expect(matches).toHaveLength(111); // row 2, row 20-29, row 200-299
  });

  it('finds a search term that a soft wrap splits, on the line where it starts', async () => {
    // Line width is 2 * maxTokens = 80 characters, so "NEEDLE" spans lines 1 and 2.
    const value = `${'x'.repeat(77)}NEEDLE${'y'.repeat(400)}`;
    const { read } = await runStep({ maxTokens: 40 }, { type: 'text', value });

    expect(await read({ pattern: 'needle' })).toBe(`1   ${'x'.repeat(77)}NEE\nEnd of matches.`);
  });

  it('finds a search term that runs across several soft wraps', async () => {
    // Line width is 80 characters, so the 170-character token runs from line 1 into line 4.
    const token = 'A1b2C3d4E5'.repeat(17);
    const value = `${'x'.repeat(77)}${token}${'y'.repeat(400)}`;
    const { read } = await runStep({ maxTokens: 40 }, { type: 'text', value });

    expect(await read({ pattern: token.toLowerCase() })).toBe(`1   ${'x'.repeat(77)}A1b\nEnd of matches.`);
  });

  it('shows the numbers and strings of JSON text exactly as the tool wrote them', async () => {
    // 9007199254740993 is past the largest integer a JS number holds exactly: parsing rounds it.
    const rows = Array.from(
      { length: 200 },
      (_, i) => `{"id":${9007199254740993n + BigInt(i)},"price":1.50,"rate":1E+2,"name":"caf\\u00e9 ${i}"}`,
    );
    const value = `[\n  ${rows.join(',\n  ')}\n]`;
    const { output, read } = await runStep({ maxTokens: 100, previewLines: 2 }, { type: 'text', value });

    expect(output.value).toBe(
      [
        'Use readToolResult with toolCallId="call_1" and optional pattern. Lines: 202',
        '1   [',
        '2   {"id":9007199254740993,"price":1.50,"rate":1E+2,"name":"caf\\u00e9 0"},',
        'Next offset=3',
      ].join('\n'),
    );
    const all = (await read({})).split('\n');
    expect(all.pop()).toBe('End of result.');
    expect(all.map(lineText)).toEqual(['[', ...rows.map((row, i) => (i < rows.length - 1 ? `${row},` : row)), ']']);
    expect(await read({ pattern: '9007199254740993' })).toBe(`2   ${rows[0]},\nEnd of matches.`);
  });

  // A CJK character costs about a token and a symbol such as ☀ more than one, so a line as wide
  // as one of Latin text would be over budget alone.
  it.each(['界', '☀'])('keeps every line and page of dense text (%s) within budget', async character => {
    const original = character.repeat(500);
    const maxTokens = 100;
    const { output, read } = await runStep({ maxTokens }, { type: 'text', value: original });

    expect(estimateTokenCount(output.value as string)).toBeLessThanOrEqual(maxTokens);
    const { pages, logical } = await pageThrough(read);
    for (const page of pages) {
      expect(estimateTokenCount(page)).toBeLessThanOrEqual(maxTokens);
      for (const line of page.split('\n').slice(0, -1)) {
        expect(estimateTokenCount(lineText(line))).toBeLessThanOrEqual(maxTokens / 2);
      }
    }
    expect(logical).toEqual([original]);
  });

  it('reports a wrapped match only on the line where it starts, whatever lowercasing does to its length', async () => {
    // "İ" lowercases to two characters, so the lowercased text is longer than the original.
    const pattern = 'İ'.repeat(170);
    const value = `${'x'.repeat(80)}${pattern}${'y'.repeat(400)}`;
    const { read } = await runStep({ maxTokens: 40 }, { type: 'text', value });

    const matches = (await read({ pattern })).split('\n');
    expect(matches.pop()).toBe('End of matches.');
    expect(matches.map(lineNumber)).toEqual([2]);
  });

  it('pages search matches and says when more remain', async () => {
    const value = Array.from({ length: 300 }, (_, i) => `row ${i}`).join('\n');
    const { read } = await runStep({ maxTokens: 50 }, { type: 'text', value });

    expect(await read({ pattern: 'row 29', limit: 2 })).toBe('30   row 29\n291   row 290\nNext offset=292');
    expect(await read({ pattern: 'row 29', offset: 299, limit: 2 })).toBe(
      '299   row 298\n300   row 299\nEnd of matches.',
    );
  });

  it('refuses a search pattern over 1000 characters', async () => {
    const { tools } = await runStep({ maxTokens: 50 }, { type: 'text', value: 'row\n'.repeat(300) });
    const schema = (tools!.readToolResult as { inputSchema: { safeParse: (input: unknown) => { success: boolean } } })
      .inputSchema;

    expect(schema.safeParse({ toolCallId: 'call_1', pattern: 'a'.repeat(1000) }).success).toBe(true);
    expect(schema.safeParse({ toolCallId: 'call_1', pattern: 'a'.repeat(1001) }).success).toBe(false);
  });

  it('still returns one line a page when the budget is too small for any line', async () => {
    const rows = Array.from({ length: 30 }, (_, i) => `row ${i}`);
    const maxTokens = 5;
    const { read } = await runStep({ maxTokens }, { type: 'text', value: rows.join('\n') });

    const { pages, logical } = await pageThrough(read);
    expect(pages[0]).toBe('1   row 0\nNext offset=2');
    expect(estimateTokenCount(pages[0]!)).toBeGreaterThan(maxTokens);
    expect(pages).toHaveLength(30);
    expect(logical).toEqual(rows);
  });

  it('pages a result of symbols that each cost more than the whole budget', async () => {
    // tokenx counts ☀ as two tokens, so one character is already over a budget of one.
    const rows = Array.from({ length: 5 }, () => '☀');
    const { read } = await runStep({ maxTokens: 1 }, { type: 'text', value: rows.join('\n') });

    const { pages, logical } = await pageThrough(read);
    expect(pages).toHaveLength(5);
    expect(logical).toEqual(rows);
  });

  it('keeps a large error result an error', async () => {
    const { output } = await runStep({ maxTokens: 50 }, { type: 'error-text', value: 'stack frame\n'.repeat(200) });

    expect(output.type).toBe('error-text');
    expect(output.value).toMatch(/^Use readToolResult with toolCallId="call_1" and optional pattern\. Lines: 201\n/);
  });

  it('offers no pattern when search is off', async () => {
    const { output, tools } = await runStep(
      { maxTokens: 50, enableSearch: false },
      { type: 'text', value: 'row\n'.repeat(300) },
    );

    expect(output.value).toMatch(/^Use readToolResult with toolCallId="call_1"\. Lines: 301\n/);
    const schema = (tools!.readToolResult as { inputSchema: { shape: Record<string, unknown> } }).inputSchema;
    expect(Object.keys(schema.shape)).toEqual(['toolCallId', 'offset', 'limit']);
  });

  it('answers RESULT_UNAVAILABLE for a tool call it did not truncate', async () => {
    const { read } = await runStep({ maxTokens: 50 }, { type: 'text', value: 'row\n'.repeat(300) });

    expect(await read({ toolCallId: 'call_unknown' })).toMatch(/^RESULT_UNAVAILABLE/);
  });

  it('sends the full result when the model cannot call the reader', async () => {
    const value = 'row\n'.repeat(300);

    const none = await runStep({ maxTokens: 50 }, { type: 'text', value }, { toolChoice: 'none' });
    expect(none.output).toEqual({ type: 'text', value });
    const forced = await runStep(
      { maxTokens: 50 },
      { type: 'text', value },
      { toolChoice: { type: 'tool', toolName: 'fetch' } },
    );
    expect(forced.output).toEqual({ type: 'text', value });
  });
});

describe('ToolResultTruncationProcessor with a workspace', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'truncation-workspace-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  const fileTools = { mastra_workspace_read_file: {}, mastra_workspace_grep: {} };

  /** Runs the request hook on a prompt holding one tool result, as one step of a request. */
  async function request(
    processor: ToolResultTruncationProcessor,
    value: string,
    step: {
      workspace?: AnyWorkspace;
      tools?: Record<string, unknown>;
      activeTools?: string[];
      state?: Record<string, unknown>;
      requestContext?: RequestContext;
    } = {},
  ) {
    const prompt: LanguageModelV2Prompt = [
      {
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId: 'call_1', toolName: 'fetch', output: { type: 'text', value } }],
      },
    ];
    const result = await processor.processLLMRequest({
      prompt,
      workspace: 'workspace' in step ? step.workspace : localWorkspace(),
      tools: step.tools ?? fileTools,
      activeTools: step.activeTools,
      state: step.state ?? {},
      requestContext: step.requestContext,
    } as unknown as ProcessLLMRequestArgs);
    const sent = result && 'prompt' in result ? result.prompt! : prompt;
    return (sent[0]!.content as Array<{ output: { value: string } }>)[0]!.output.value;
  }

  const savedPath = (preview: string) => /^Full result saved to (\S+)\. Lines: \d+\n/.exec(preview)![1]!;
  /** The file a preview points at, as it is on disk. */
  const saved = (preview: string) => fs.readFile(path.join(tempDir, savedPath(preview)), 'utf8');
  const files = () => fs.readdir(path.join(tempDir, 'tool-results')).catch(() => [] as string[]);
  const rows = (name: string) => Array.from({ length: 300 }, (_, i) => `${name} ${i}`).join('\n');

  /** Runs both hooks of one step for an agent whose workspace is `workspace`, as the loop does. */
  async function step(
    processor: ToolResultTruncationProcessor,
    workspace: AnyWorkspace | undefined,
    tools: Record<string, unknown> = fileTools,
    requestContext?: RequestContext,
  ) {
    const state = {};
    const stepResult = await processor.processInputStep({
      messages: [storedResult(rows('row'))],
      tools,
      state,
      agent: { getWorkspace: async () => workspace },
      requestContext,
    } as unknown as ProcessInputStepArgs);
    const stepTools = stepResult?.tools ?? tools;
    return {
      toolNames: Object.keys(stepTools),
      sent: await request(processor, rows('row'), { workspace, tools: stepTools, state, requestContext }),
    };
  }

  const localWorkspace = (config = {}) =>
    new Workspace({ filesystem: new LocalFilesystem({ basePath: tempDir }), ...config });

  const mounted = (readOnly = false) =>
    new Workspace({ mounts: { '/data': new LocalFilesystem({ basePath: tempDir, readOnly }) } });
  const readOnlyWorkspace = () =>
    new Workspace({ filesystem: new LocalFilesystem({ basePath: tempDir, readOnly: true }) });
  const noReadTool = () => localWorkspace({ tools: { mastra_workspace_read_file: { enabled: false } } });
  const auto = { storage: 'auto' } as const;
  const autoInMounts = { ...auto, directory: '/data/tool-results' };

  // Where the rest of a large result goes, for each `storage` and kind of workspace. A file means
  // no reader tool is added; the reader means no file is written.
  it.each<
    [
      name: string,
      options: ToolResultTruncationProcessorOptions,
      workspace: () => AnyWorkspace | undefined,
      tools: Record<string, unknown>,
      goesTo: 'file' | 'reader',
    ]
  >([
    ['by default, to the reader though the agent has a workspace', {}, () => localWorkspace(), fileTools, 'reader'],
    ["with storage: 'in-memory', to the reader", { storage: 'in-memory' }, () => localWorkspace(), fileTools, 'reader'],
    ["with storage: 'workspace', to a file", { storage: 'workspace' }, () => localWorkspace(), fileTools, 'file'],
    ["with storage: 'auto', to a file when the agent has a workspace", auto, () => localWorkspace(), fileTools, 'file'],
    [
      "with storage: 'auto', to the reader when the agent has no workspace",
      auto,
      () => undefined,
      { fetch: {} },
      'reader',
    ],
    [
      "with storage: 'auto', to the reader when the workspace is read-only",
      auto,
      readOnlyWorkspace,
      fileTools,
      'reader',
    ],
    [
      "with storage: 'auto', to the reader when the workspace read tool is off",
      auto,
      noReadTool,
      { mastra_workspace_grep: {} },
      'reader',
    ],
    [
      "with storage: 'auto', to the reader when the directory is outside every mount",
      auto,
      () => mounted(),
      fileTools,
      'reader',
    ],
    [
      "with storage: 'auto', to the reader when the directory is in a read-only mount",
      autoInMounts,
      () => mounted(true),
      fileTools,
      'reader',
    ],
    [
      "with storage: 'auto', to a file when the directory is in a writable mount",
      autoInMounts,
      () => mounted(),
      fileTools,
      'file',
    ],
  ])('sends the rest of a result, %s', async (_name, options, workspace, tools, goesTo) => {
    const processor = new ToolResultTruncationProcessor({ maxTokens: 50, ...options });

    const { toolNames, sent } = await step(processor, workspace(), tools);

    if (goesTo === 'file') {
      const directory = (options.directory ?? 'tool-results').replace(/\//g, '\\/');
      expect(toolNames).not.toContain('readToolResult');
      expect(sent).toMatch(
        new RegExp(`^Full result saved to ${directory}\\/fetch-[0-9a-f]{12}\\.txt\\. Lines: 300\\n`),
      );
      expect(await files()).toHaveLength(1);
    } else {
      expect(toolNames).toContain('readToolResult');
      expect(sent).toMatch(/^Use readToolResult with toolCallId="call_1" and optional pattern\. Lines: 300\n/);
      expect(await files()).toEqual([]);
    }
  });

  it.each<[name: string, workspace: () => AnyWorkspace | undefined]>([
    ['the agent has no workspace', () => undefined],
    ['the workspace is read-only', readOnlyWorkspace],
    ['the directory is outside every mount', () => mounted()],
  ])("fails with a clear error with storage: 'workspace' when %s", async (_name, workspace) => {
    const processor = new ToolResultTruncationProcessor({ maxTokens: 50, storage: 'workspace' });

    await expect(request(processor, rows('row'), { workspace: workspace() })).rejects.toThrow(
      `storage 'workspace' needs an agent workspace that can write to "tool-results"`,
    );
    // A result within budget needs no workspace.
    expect(await request(processor, 'small', { workspace: workspace() })).toBe('small');
  });

  it('measures a result again when the same tool call id carries a different one later in the request', async () => {
    const processor = new ToolResultTruncationProcessor({ maxTokens: 50, storage: 'workspace' });
    const state = {};

    // A size is remembered for the request, by the result's text and not by its tool call id.
    expect(await request(processor, 'small', { state })).toBe('small');
    expect(await request(processor, rows('row'), { state })).toMatch(/^Full result saved to /);
    expect(await request(processor, 'small', { state })).toBe('small');
    expect(await request(processor, rows('row'), { state })).toMatch(/^Full result saved to /);
  });

  it("writes each caller's result to the filesystem the workspace picks for that request", async () => {
    // The setup the docs give for separate storage per user: the workspace has no fixed filesystem.
    const perUser = new Workspace({
      filesystem: ({ requestContext }) =>
        new LocalFilesystem({ basePath: path.join(tempDir, requestContext.get('user-id') as string) }),
    });
    const as = (user: string) => new RequestContext([['user-id', user]]);
    const filesOf = (user: string) => fs.readdir(path.join(tempDir, user, 'tool-results')).catch(() => [] as string[]);

    const forced = new ToolResultTruncationProcessor({ maxTokens: 50, storage: 'workspace' });
    const preview = await request(forced, rows('row'), { workspace: perUser, requestContext: as('ada') });

    expect(await fs.readFile(path.join(tempDir, 'ada', savedPath(preview)), 'utf8')).toBe(rows('row'));
    expect(await filesOf('grace')).toEqual([]);

    // 'auto' sees the same filesystem when it decides whether to add the reader.
    const detected = new ToolResultTruncationProcessor({ maxTokens: 50, storage: 'auto' });
    const { toolNames } = await step(detected, perUser, fileTools, as('grace'));

    expect(toolNames).not.toContain('readToolResult');
    expect(await filesOf('grace')).toHaveLength(1);
    expect(await filesOf('ada')).toHaveLength(1);
  });

  it('keeps two results that share a tool call id in separate files', async () => {
    // Some providers number tool calls from 1 in every thread, and both results come from one tool.
    const processor = new ToolResultTruncationProcessor({ maxTokens: 50, storage: 'workspace' });

    const first = savedPath(await request(processor, rows('alpha')));
    const second = savedPath(await request(processor, rows('beta')));

    expect(first).not.toBe(second);
    expect(await fs.readFile(path.join(tempDir, first), 'utf8')).toBe(rows('alpha'));
    expect(await fs.readFile(path.join(tempDir, second), 'utf8')).toBe(rows('beta'));
  });

  it('writes a result once, and sends the same preview on every step and every request', async () => {
    const processor = new ToolResultTruncationProcessor({ maxTokens: 50, storage: 'workspace' });
    const state = {};

    const preview = await request(processor, rows('row'), { state });
    const [name] = await files();
    const written = await fs.stat(path.join(tempDir, 'tool-results', name!));

    // A later step of the same request, then a new request.
    expect(await request(processor, rows('row'), { state })).toBe(preview);
    expect(await request(processor, rows('row'))).toBe(preview);
    expect(await files()).toEqual([name]);
    expect((await fs.stat(path.join(tempDir, 'tool-results', name!))).mtimeMs).toBe(written.mtimeMs);
  });

  it('writes to the directory it is given and names the tools as the workspace renamed them', async () => {
    const processor = new ToolResultTruncationProcessor({
      maxTokens: 50,
      previewLines: 1,
      storage: 'workspace',
      directory: 'scratch/results/',
    });
    const workspace = new Workspace({
      filesystem: new LocalFilesystem({ basePath: tempDir }),
      tools: { mastra_workspace_read_file: { name: 'view' }, mastra_workspace_grep: { name: 'search' } },
    });

    const preview = await request(processor, rows('row'), { workspace, tools: { view: {}, search: {} } });

    expect(preview).toMatch(
      /^Full result saved to scratch\/results\/fetch-[0-9a-f]{12}\.txt\. Lines: 300\nRead it with view \(path, offset, limit\) or search it with search\.\n {5}1→row 0$/,
    );
    expect(await saved(preview)).toBe(rows('row'));
  });

  it('sends the full result when the model cannot call the read tool on this step', async () => {
    const processor = new ToolResultTruncationProcessor({ maxTokens: 50, storage: 'workspace' });

    expect(await request(processor, rows('row'), { activeTools: ['fetch'] })).toBe(rows('row'));
    expect(await request(processor, rows('row'), { tools: { fetch: {} } })).toBe(rows('row'));
    expect(await files()).toEqual([]);
  });

  it('never writes what the model read back from a result file to another file', async () => {
    const processor = new ToolResultTruncationProcessor({ maxTokens: 50, storage: 'workspace' });
    const prompt: LanguageModelV2Prompt = [
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call_2',
            toolName: 'mastra_workspace_read_file',
            output: { type: 'text', value: rows('row') },
          },
        ],
      },
    ];

    const result = await processor.processLLMRequest({
      prompt,
      workspace: localWorkspace(),
      tools: fileTools,
      state: {},
    } as unknown as ProcessLLMRequestArgs);

    expect(result).toBeUndefined();
    expect(await files()).toEqual([]);
  });

  it('wraps a long line in the file so the workspace read tool can return every part of it', async () => {
    const maxTokens = 100;
    const processor = new ToolResultTruncationProcessor({ maxTokens, storage: 'workspace' });
    const long = '界'.repeat(5000);

    const preview = await request(processor, `${long}\nsecond line`);

    expect(estimateTokenCount(preview)).toBeLessThanOrEqual(maxTokens);
    const lines = (await saved(preview)).split('\n');
    expect(preview).toContain(`Lines: ${lines.length}\n`);
    expect(lines.at(-1)).toBe('second line');
    expect(lines.slice(0, -1).join('')).toBe(long);
    expect(Math.max(...lines.map(line => estimateTokenCount(line)))).toBeLessThanOrEqual(maxTokens / 2);
  });

  it('splits a long line after a space and tells the model, so a search still finds whole words', async () => {
    const processor = new ToolResultTruncationProcessor({ maxTokens: 100, storage: 'workspace' });
    const long = 'alpha beta gamma '.repeat(400);

    const preview = await request(processor, long);

    const lines = (await saved(preview)).split('\n');
    expect(lines.join('')).toBe(long);
    expect(lines.length).toBeGreaterThan(1);
    // No word is cut: every line holds whole words and ends on the space after one.
    for (const line of lines) expect(line).toMatch(/^((alpha|beta|gamma) )+$/);
    expect(preview).toContain(
      'or search it with mastra_workspace_grep. Long lines are split in the file: search for one word at a time.\n',
    );
  });

  it('says nothing about split lines when no line was split, or when the model has no search tool', async () => {
    const processor = new ToolResultTruncationProcessor({ maxTokens: 100, storage: 'workspace' });

    const shortLines = await request(processor, rows('row'));
    const noSearch = await request(processor, 'alpha beta gamma '.repeat(400), {
      tools: { mastra_workspace_read_file: {} },
    });

    expect(shortLines).not.toContain('split');
    expect(noSearch).not.toContain('split');
  });

  it('wraps lines to half of what the workspace read tool returns in one call', async () => {
    const processor = new ToolResultTruncationProcessor({ maxTokens: 5000, storage: 'workspace' });
    const smallReads = localWorkspace({ tools: { mastra_workspace_read_file: { maxOutputTokens: 400 } } });
    const long = '界'.repeat(6000);

    const preview = await request(processor, long, { workspace: smallReads });

    const lines = (await saved(preview)).split('\n');
    expect(lines.join('')).toBe(long);
    expect(Math.max(...lines.map(line => estimateTokenCount(line)))).toBeLessThanOrEqual(200);
  });

  it('shows the start of the first line when the budget has no room for all of it', async () => {
    const maxTokens = 80;
    const processor = new ToolResultTruncationProcessor({ maxTokens, storage: 'workspace' });

    const preview = await request(processor, '界'.repeat(5000));

    expect(estimateTokenCount(preview)).toBeLessThanOrEqual(maxTokens);
    expect(preview).toMatch(/\n {5}1→界+…$/);
  });

  it('writes the file again when it is deleted during a run', async () => {
    const processor = new ToolResultTruncationProcessor({ maxTokens: 50, storage: 'workspace' });
    const state = {};
    const first = await request(processor, rows('row'), { state });
    await fs.rm(path.join(tempDir, savedPath(first)));

    const second = await request(processor, rows('row'), { state });

    expect(second).toBe(first);
    expect(await saved(second)).toBe(rows('row'));
  });

  it('stops naming the search tool on a step where the model can no longer call it', async () => {
    const processor = new ToolResultTruncationProcessor({ maxTokens: 50, storage: 'workspace' });
    const state = {};
    const both = await request(processor, rows('row'), { state });

    const readOnly = await request(processor, rows('row'), { state, activeTools: ['mastra_workspace_read_file'] });

    expect(both).toContain('or search it with mastra_workspace_grep.');
    expect(readOnly).toContain('Read it with mastra_workspace_read_file (path, offset, limit).\n');
    expect(savedPath(readOnly)).toBe(savedPath(both));
  });
});

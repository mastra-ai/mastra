import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { LanguageModelV2ToolResultOutput } from '@ai-sdk/provider-v5';
import { estimateTokenCount } from 'tokenx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MessageList } from '../../agent/message-list';
import type { MastraDBMessage } from '../../agent/message-list';
import { readToolResultFromMessageList } from '../../loop/shared/read-tool-result';
import {
  commitToolResult,
  resolveModelOutputAfterToolResultProcessors,
} from '../../loop/shared/steps/tool-result-commit-core';
import { RequestContext } from '../../request-context';
import { LocalFilesystem } from '../../workspace/filesystem';
import { Workspace } from '../../workspace/workspace';
import type { AnyWorkspace } from '../../workspace/workspace';
import type { ProcessInputStepArgs, ProcessToolResultArgs } from '../index';
import { ToolResultTruncationProcessor } from './tool-result-truncation';
import type { ToolResultTruncationProcessorOptions } from './tool-result-truncation';

/**
 * The scenario suites (`tool-result-truncation.scenario.test.ts` and
 * `tool-result-truncation-workspace.scenario.test.ts`) cover the processor inside a real agent
 * loop, on every engine. These cases cover the line layout and paging edge cases a model can
 * hit, what is saved beside a result, and where the rest of a result goes for each kind of
 * workspace.
 */

type Reader = { execute: (input: Record<string, unknown>, context: unknown) => Promise<string> };

type Environment = {
  workspace?: AnyWorkspace;
  tools?: Record<string, unknown>;
  activeTools?: string[];
  toolChoice?: ProcessInputStepArgs['toolChoice'];
  requestContext?: RequestContext;
  /** Messages loaded from storage: the turns before this request. */
  history?: MastraDBMessage[];
};

type ToolCall = {
  toolCallId?: string;
  toolName?: string;
  /** What the tool's `toModelOutput` made of the result. */
  modelOutput?: unknown;
  providerExecuted?: boolean;
  /** An output processor listed before this one, run on the same result first. */
  earlierProcessor?: (messageList: MessageList, toolCallId: string) => void;
};

/**
 * One request to an agent that has the processor in both of its processor lists, driven the way
 * the loop drives it: the input-step hook before each model call, the tool-result hook when a
 * tool returns, then the loop's own commit of the result to the message list.
 */
class AgentRequest {
  readonly state: Record<string, unknown> = {};
  readonly messageList = new MessageList();
  private stepNumber = 0;

  constructor(
    private readonly processor: ToolResultTruncationProcessor,
    private readonly env: Environment = {},
  ) {
    if (env.history) this.messageList.add(env.history, 'memory');
    this.messageList.add('Go on.', 'input');
  }

  private get context() {
    return {
      state: this.state,
      agent: { getWorkspace: async () => this.env.workspace },
      requestContext: this.env.requestContext,
    };
  }

  /** The input-step hook of the next step. Returns what the model is offered on it. */
  async step() {
    const tools = this.env.tools ?? { fetch: {} };
    const result = await this.processor.processInputStep({
      ...this.context,
      messages: this.messageList.get.all.db(),
      tools,
      activeTools: this.env.activeTools,
      toolChoice: this.env.toolChoice,
      stepNumber: this.stepNumber++,
    } as unknown as ProcessInputStepArgs);
    return { tools: result?.tools ?? tools, activeTools: result?.activeTools ?? this.env.activeTools };
  }

  /** The model calls a tool and it returns `result`: the tool-result hook, then the commit. */
  async toolReturns(result: unknown, call: ToolCall = {}) {
    const { toolCallId = 'call_1', toolName = 'fetch', modelOutput } = call;
    this.messageList.add(
      {
        id: `call-${this.messageList.get.all.db().length}`,
        role: 'assistant',
        createdAt: new Date(),
        content: {
          format: 2,
          parts: [{ type: 'tool-invocation', toolInvocation: { state: 'call', toolCallId, toolName, args: {} } }],
        },
      },
      'response',
    );
    call.earlierProcessor?.(this.messageList, toolCallId);
    const providerMetadata = modelOutput === undefined ? undefined : { mastra: { modelOutput } };
    // Every processor in the list is handed the value the tool returned.
    await this.processor.processToolResult({
      ...this.context,
      messages: this.messageList.get.all.db(),
      messageList: this.messageList,
      toolCallId,
      toolName,
      args: {},
      result,
      modelOutput,
      providerExecuted: call.providerExecuted,
    } as unknown as ProcessToolResultArgs);
    commitToolResult({
      messageList: this.messageList,
      outcome: { kind: 'result', result: readToolResultFromMessageList(this.messageList, toolCallId) ?? result },
      toolCallId,
      toolName,
      toolArgs: {},
      providerMetadata: await resolveModelOutputAfterToolResultProcessors({
        messageList: this.messageList,
        tool: undefined,
        toolName,
        toolCallId,
        resultBeforeProcessors: result,
        providerMetadata,
      }),
    });
  }

  /** What the next model call is sent for the latest result of `toolCallId`. */
  async sent(toolCallId = 'call_1'): Promise<LanguageModelV2ToolResultOutput> {
    let output: LanguageModelV2ToolResultOutput | undefined;
    for (const message of await this.messageList.get.all.aiV5.llmPrompt()) {
      if (message.role !== 'tool') continue;
      for (const part of message.content) {
        if (part.type === 'tool-result' && part.toolCallId === toolCallId) output = part.output;
      }
    }
    return output!;
  }

  /** The reader the model is offered on the next step, reading `call_1` unless told otherwise. */
  async reader() {
    const { tools } = await this.step();
    const reader = tools.readToolResult as Reader;
    return (input: Record<string, unknown>) => reader.execute({ toolCallId: 'call_1', ...input }, undefined);
  }

  /** The stored result of `toolCallId`, as the app and storage have it. */
  stored(toolCallId = 'call_1') {
    const parts = this.messageList.get.all.db().flatMap(message => message.content.parts ?? []);
    return parts.findLast(part => part.type === 'tool-invocation' && part.toolInvocation.toolCallId === toolCallId) as {
      toolInvocation: { result: unknown };
      providerMetadata?: { mastra?: Record<string, unknown> };
    };
  }

  /** The messages of this request as storage would hand them to a later one. */
  saved(): MastraDBMessage[] {
    return structuredClone(this.messageList.get.all.db());
  }
}

/**
 * One step in which a tool returns `output`. A text output is the tool's own result; any other
 * output is what the tool's `toModelOutput` made of it.
 */
async function runStep(
  options: ToolResultTruncationProcessorOptions,
  output: LanguageModelV2ToolResultOutput,
  env: Environment = {},
) {
  const request = new AgentRequest(new ToolResultTruncationProcessor(options), env);
  const { tools } = await request.step();
  if (output.type === 'text') await request.toolReturns(output.value);
  else await request.toolReturns({ raw: true }, { modelOutput: output });
  return { request, tools, output: await request.sent(), read: await request.reader() };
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

  it('offers the reader on every step, whatever the results and toolChoice are', async () => {
    const processor = new ToolResultTruncationProcessor({ maxTokens: 50 });
    const request = new AgentRequest(processor);
    const describe = async (stepRequest: AgentRequest) => {
      const { tools } = await stepRequest.step();
      const reader = tools.readToolResult as { description: string; inputSchema: { shape: object } };
      return {
        names: Object.keys(tools),
        description: reader.description,
        input: Object.keys(reader.inputSchema.shape),
      };
    };

    // Before any result, after a large one, and on steps where the model may not call a tool.
    const before = await describe(request);
    await request.toolReturns('row\n'.repeat(300));
    const after = await describe(request);
    const none = await describe(new AgentRequest(processor, { toolChoice: 'none', history: request.saved() }));
    const forced = await describe(
      new AgentRequest(processor, { toolChoice: { type: 'tool', toolName: 'fetch' }, history: request.saved() }),
    );

    expect(before.names).toEqual(['fetch', 'readToolResult']);
    expect([after, none, forced]).toEqual([before, before, before]);
  });

  it('adds the reader to the active tools when the step limits them', async () => {
    const request = new AgentRequest(new ToolResultTruncationProcessor({ maxTokens: 50 }), { activeTools: ['fetch'] });

    expect((await request.step()).activeTools).toEqual(['fetch', 'readToolResult']);
  });

  it('saves the preview once and sends it again on every later step and after a reload', async () => {
    const value = 'row\n'.repeat(300);
    const { request, output } = await runStep({ maxTokens: 50, previewLines: 2 }, { type: 'text', value });

    expect(output).toEqual({
      type: 'text',
      value:
        'Use readToolResult with toolCallId="call_1" and optional pattern. Lines: 301\n1   row\n2   row\nNext offset=3',
    });
    // The result itself is stored as the tool returned it.
    expect(request.stored().toolInvocation.result).toBe(value);

    await request.step();
    expect(await request.sent()).toEqual(output);

    // A new request on the same thread, with a budget that would make a different preview.
    const reloaded = new AgentRequest(new ToolResultTruncationProcessor({ maxTokens: 500, previewLines: 9 }), {
      history: request.saved(),
    });
    await reloaded.step();
    expect(await reloaded.sent()).toEqual(output);
  });

  it('numbers the lines as the saved preview did when maxTokens changes after a reload', async () => {
    // Line width is 2 * maxTokens = 80 characters, so each of these lines wraps onto a second one.
    const value = Array.from({ length: 40 }, (_, i) => `${i}: ${'status ok, '.repeat(10)}end`).join('\n');
    const { request, read } = await runStep({ maxTokens: 40 }, { type: 'text', value });
    const lines = await read({});
    expect(lines).toContain('\n2+  ');

    // With a line width of 800 no line would wrap, and every line number after the first would move.
    const wider = new AgentRequest(new ToolResultTruncationProcessor({ maxTokens: 400 }), { history: request.saved() });

    expect(await (await wider.reader())({})).toBe(lines);
  });

  it('reads back only what toModelOutput showed the model, on a later step and after a reload', async () => {
    const customers = Array.from({ length: 300 }, (_, i) => ({ name: `Customer ${i}`, card: `4111-0000-${i}` }));
    const modelOutput = { type: 'text', value: customers.map(customer => customer.name).join('\n') };
    const request = new AgentRequest(new ToolResultTruncationProcessor({ maxTokens: 50, previewLines: 2 }));
    await request.step();
    await request.toolReturns(customers, { modelOutput });

    expect((await request.sent()).value).toBe(
      'Use readToolResult with toolCallId="call_1" and optional pattern. Lines: 300\n1   Customer 0\n2   Customer 1\nNext offset=3',
    );
    // The app and storage keep the raw result, card numbers included.
    expect(request.stored().toolInvocation.result).toEqual(customers);

    const reloaded = new AgentRequest(new ToolResultTruncationProcessor({ maxTokens: 50 }), {
      history: request.saved(),
    });
    for (const read of [await request.reader(), await reloaded.reader()]) {
      expect(await read({})).not.toContain('4111');
      expect(await read({ pattern: '4111' })).toBe('No matches.');
      expect(await read({ pattern: 'customer 299' })).toBe('300   Customer 299\nEnd of matches.');
    }
  });

  it('previews the result an earlier processor redacted, and leaves that redaction in place', async () => {
    const secret = 'card 4111-0000\n'.repeat(300);
    const redacted = 'card [REDACTED]\n'.repeat(300);
    const request = new AgentRequest(new ToolResultTruncationProcessor({ maxTokens: 50 }));
    await request.step();

    await request.toolReturns(secret, {
      earlierProcessor: (messageList, toolCallId) =>
        messageList.updateToolInvocation({
          type: 'tool-invocation',
          toolInvocation: { state: 'result', toolCallId, toolName: 'fetch', args: {}, result: redacted },
        }),
    });

    expect((await request.sent()).value).toContain('1   card [REDACTED]');
    expect(await (await request.reader())({})).not.toContain('4111');
    expect(request.stored().toolInvocation.result).toBe(redacted);
  });

  it('reads the latest result when a later call reuses a tool call id', async () => {
    // Some providers number tool calls from 1 on every turn.
    const processor = new ToolResultTruncationProcessor({ maxTokens: 50 });
    const first = new AgentRequest(processor);
    await first.step();
    await first.toolReturns(Array.from({ length: 300 }, (_, i) => `alpha ${i}`).join('\n'));

    const second = new AgentRequest(processor, { history: first.saved() });
    await second.step();
    await second.toolReturns(Array.from({ length: 300 }, (_, i) => `beta ${i}`).join('\n'));

    expect((await second.sent()).value).toContain('1   beta 0');
    expect(await (await second.reader())({ offset: 300 })).toBe('300   beta 299\nEnd of result.');
  });

  it('leaves alone a result within budget, one a provider ran, and one it cannot offer a reader for', async () => {
    const large = 'row\n'.repeat(300);
    const untouched = async (request: AgentRequest, result: string, call: ToolCall = {}) => {
      await request.toolReturns(result, call);
      expect(await request.sent(call.toolCallId)).toEqual({ type: 'text', value: result });
      expect(request.stored(call.toolCallId).providerMetadata?.mastra).toBeUndefined();
    };
    const processor = new ToolResultTruncationProcessor({ maxTokens: 50 });

    const request = new AgentRequest(processor);
    await request.step();
    await untouched(request, 'small');
    await untouched(request, large, { toolCallId: 'call_2', providerExecuted: true });

    // The app has its own tool of the reader's name, which the processor never shadows.
    const ownReader = new AgentRequest(processor, { tools: { fetch: {}, readToolResult: {} } });
    expect(Object.keys((await ownReader.step()).tools)).toEqual(['fetch', 'readToolResult']);
    await untouched(ownReader, large);

    // The processor is an output processor only: no step offered the reader.
    await untouched(new AgentRequest(processor), large);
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

  const fileTools = { fetch: {}, mastra_workspace_read_file: {}, mastra_workspace_grep: {} };

  const localWorkspace = (config = {}) =>
    new Workspace({ filesystem: new LocalFilesystem({ basePath: tempDir }), ...config });
  const mounted = (readOnly = false) =>
    new Workspace({ mounts: { '/data': new LocalFilesystem({ basePath: tempDir, readOnly }) } });
  const readOnlyWorkspace = () =>
    new Workspace({ filesystem: new LocalFilesystem({ basePath: tempDir, readOnly: true }) });

  /** A request to an agent with a local workspace and its file tools, unless `env` says otherwise. */
  const agentRequest = (processor: ToolResultTruncationProcessor, env: Environment = {}) =>
    new AgentRequest(processor, {
      ...env,
      workspace: 'workspace' in env ? env.workspace : localWorkspace(),
      tools: env.tools ?? fileTools,
    });

  /** One step in which a tool returns `value`. Returns the text the model is sent for it. */
  async function returned(
    processor: ToolResultTruncationProcessor,
    value: string,
    env: Environment = {},
    call: ToolCall = {},
  ) {
    const request = agentRequest(processor, env);
    const { tools } = await request.step();
    await request.toolReturns(value, call);
    return { request, toolNames: Object.keys(tools), sent: (await request.sent(call.toolCallId)).value as string };
  }

  const savedPath = (preview: string) => /^Full result saved to (\S+)\. Lines: \d+\n/.exec(preview)![1]!;
  /** The file a preview points at, as it is on disk. */
  const saved = (preview: string) => fs.readFile(path.join(tempDir, savedPath(preview)), 'utf8');
  const files = () => fs.readdir(path.join(tempDir, 'tool-results')).catch(() => [] as string[]);
  const rows = (name: string) => Array.from({ length: 300 }, (_, i) => `${name} ${i}`).join('\n');

  const auto = { storage: 'auto' } as const;
  const autoInMounts = { ...auto, directory: '/data/tool-results' };
  const noReadTool = { fetch: {}, mastra_workspace_grep: {} };

  // Where the rest of a large result goes, for each `storage` and kind of workspace. A file is
  // read with the workspace tools; otherwise the result stays in history for the reader.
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
      "with storage: 'auto', to the reader when the model cannot call the workspace read tool",
      auto,
      () => localWorkspace(),
      noReadTool,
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

    const { toolNames, sent, request } = await returned(processor, rows('row'), { workspace: workspace(), tools });

    // Only 'workspace' never needs the reader: with the others a result may stay in history.
    expect(toolNames.includes('readToolResult')).toBe(options.storage !== 'workspace');
    // The stored result is the one the tool returned, wherever the rest of it is read from.
    expect(request.stored().toolInvocation.result).toBe(rows('row'));
    if (goesTo === 'file') {
      const directory = (options.directory ?? 'tool-results').replace(/\//g, '\\/');
      expect(sent).toMatch(
        new RegExp(`^Full result saved to ${directory}\\/fetch-[0-9a-f]{12}\\.txt\\. Lines: 300\\n`),
      );
      expect(await files()).toHaveLength(1);
    } else {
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

    await expect(returned(processor, rows('row'), { workspace: workspace() })).rejects.toThrow(
      `storage 'workspace' needs an agent workspace that can write to "tool-results"`,
    );
    // A result within budget needs no workspace.
    expect((await returned(processor, 'small', { workspace: workspace() })).sent).toBe('small');
  });

  it('writes a result once, then leaves the workspace alone for the rest of the run', async () => {
    const filesystem = new LocalFilesystem({ basePath: tempDir });
    const calls = [vi.spyOn(filesystem, 'exists'), vi.spyOn(filesystem, 'writeFile'), vi.spyOn(filesystem, 'readFile')];
    const touches = () => calls.reduce((count, spy) => count + spy.mock.calls.length, 0);
    const processor = new ToolResultTruncationProcessor({ maxTokens: 50, storage: 'workspace' });

    const { request, sent } = await returned(processor, rows('row'), { workspace: new Workspace({ filesystem }) });
    expect(await saved(sent)).toBe(rows('row'));
    const afterWrite = touches();

    // Three more steps of the run, each with a model call that sends the saved preview.
    for (let step = 0; step < 3; step++) {
      await request.step();
      expect((await request.sent()).value).toBe(sent);
    }
    expect(touches()).toBe(afterWrite);

    // The same result again, from another call: the file is found, not written a second time.
    await request.toolReturns(rows('row'), { toolCallId: 'call_2' });
    expect(savedPath((await request.sent('call_2')).value as string)).toBe(savedPath(sent));
    expect(calls[1]!.mock.calls).toHaveLength(1);
  });

  it('puts back a file the workspace lost, once, at the start of the next request', async () => {
    const filesystem = new LocalFilesystem({ basePath: tempDir });
    const workspace = new Workspace({ filesystem });
    const processor = new ToolResultTruncationProcessor({ maxTokens: 50, storage: 'workspace' });
    const first = await returned(processor, rows('row'), { workspace });
    // The sandbox is replaced between turns.
    await fs.rm(path.join(tempDir, 'tool-results'), { recursive: true });
    const exists = vi.spyOn(filesystem, 'exists');

    // A budget that would lay the file out differently, were the result processed again.
    const next = agentRequest(new ToolResultTruncationProcessor({ maxTokens: 20, storage: 'workspace' }), {
      workspace,
      history: first.request.saved(),
    });
    await next.step();

    expect((await next.sent()).value).toBe(first.sent);
    expect(await saved(first.sent)).toBe(rows('row'));
    // One check for the one saved file. Later steps make none.
    await next.step();
    expect(exists.mock.calls).toEqual([[savedPath(first.sent)]]);
  });

  it('does not look at the workspace when the history holds no saved file', async () => {
    const getWorkspace = vi.fn(async () => localWorkspace());
    const processor = new ToolResultTruncationProcessor({ maxTokens: 50, storage: 'workspace' });

    await processor.processInputStep({
      messages: [],
      tools: fileTools,
      stepNumber: 0,
      state: {},
      agent: { getWorkspace },
    } as unknown as ProcessInputStepArgs);

    expect(getWorkspace).not.toHaveBeenCalled();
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
    const ada = await returned(forced, rows('row'), { workspace: perUser, requestContext: as('ada') });

    expect(await fs.readFile(path.join(tempDir, 'ada', savedPath(ada.sent)), 'utf8')).toBe(rows('row'));
    expect(await filesOf('grace')).toEqual([]);

    // 'auto' finds the same filesystem, and so does putting a lost file back.
    const detected = new ToolResultTruncationProcessor({ maxTokens: 50, storage: 'auto' });
    const grace = await returned(detected, rows('row'), { workspace: perUser, requestContext: as('grace') });
    await fs.rm(path.join(tempDir, 'grace'), { recursive: true });
    await agentRequest(detected, {
      workspace: perUser,
      requestContext: as('grace'),
      history: grace.request.saved(),
    }).step();

    expect(await filesOf('grace')).toHaveLength(1);
    expect(await filesOf('ada')).toHaveLength(1);
  });

  it('keeps two results that share a tool call id in separate files', async () => {
    // Some providers number tool calls from 1 in every thread, and both results come from one tool.
    const processor = new ToolResultTruncationProcessor({ maxTokens: 50, storage: 'workspace' });

    const first = savedPath((await returned(processor, rows('alpha'))).sent);
    const second = savedPath((await returned(processor, rows('beta'))).sent);

    expect(first).not.toBe(second);
    expect(await fs.readFile(path.join(tempDir, first), 'utf8')).toBe(rows('alpha'));
    expect(await fs.readFile(path.join(tempDir, second), 'utf8')).toBe(rows('beta'));
  });

  it('writes only what toModelOutput showed the model, also when it puts a lost file back', async () => {
    const processor = new ToolResultTruncationProcessor({ maxTokens: 50, storage: 'workspace' });
    const customers = Array.from({ length: 300 }, (_, i) => ({ name: `Customer ${i}`, card: `4111-0000-${i}` }));
    const names = customers.map(customer => customer.name).join('\n');
    const request = agentRequest(processor);
    await request.step();
    await request.toolReturns(customers, { modelOutput: { type: 'text', value: names } });
    const preview = (await request.sent()).value as string;

    expect(await saved(preview)).toBe(names);

    await fs.rm(path.join(tempDir, 'tool-results'), { recursive: true });
    await agentRequest(processor, { history: request.saved() }).step();

    expect(await saved(preview)).toBe(names);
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

    const { sent } = await returned(processor, rows('row'), { workspace, tools: { fetch: {}, view: {}, search: {} } });

    expect(sent).toMatch(
      /^Full result saved to scratch\/results\/fetch-[0-9a-f]{12}\.txt\. Lines: 300\nRead it with view \(path, offset, limit\) or search it with search\.\n {5}1→row 0$/,
    );
    expect(await saved(sent)).toBe(rows('row'));
  });

  it("sends the full result with storage: 'workspace' when the model cannot call the read tool on that step", async () => {
    const processor = new ToolResultTruncationProcessor({ maxTokens: 50, storage: 'workspace' });

    expect((await returned(processor, rows('row'), { activeTools: ['fetch'] })).sent).toBe(rows('row'));
    expect((await returned(processor, rows('row'), { tools: noReadTool })).sent).toBe(rows('row'));
    expect(await files()).toEqual([]);
  });

  it('names the search tool only when the model can call it on the step the result arrives', async () => {
    const processor = new ToolResultTruncationProcessor({ maxTokens: 50, storage: 'workspace' });

    const both = await returned(processor, rows('row'));
    const readOnly = await returned(processor, rows('row'), { activeTools: ['fetch', 'mastra_workspace_read_file'] });

    expect(both.sent).toContain('or search it with mastra_workspace_grep.');
    expect(readOnly.sent).toContain('Read it with mastra_workspace_read_file (path, offset, limit).\n');
    expect(savedPath(readOnly.sent)).toBe(savedPath(both.sent));
  });

  it("writes a large result of the app's own readToolResult tool to a file like any other", async () => {
    const processor = new ToolResultTruncationProcessor({ maxTokens: 50, storage: 'workspace' });

    const { sent } = await returned(
      processor,
      rows('row'),
      { tools: { ...fileTools, readToolResult: {} } },
      { toolName: 'readToolResult' },
    );

    expect(await saved(sent)).toBe(rows('row'));
  });

  it('never writes what the model read back from a result file to another file', async () => {
    const processor = new ToolResultTruncationProcessor({ maxTokens: 50, storage: 'workspace' });

    for (const toolName of ['mastra_workspace_read_file', 'mastra_workspace_grep']) {
      expect((await returned(processor, rows('row'), {}, { toolName })).sent).toBe(rows('row'));
    }
    expect(await files()).toEqual([]);
  });

  it('wraps a long line in the file so the workspace read tool can return every part of it', async () => {
    const maxTokens = 100;
    const processor = new ToolResultTruncationProcessor({ maxTokens, storage: 'workspace' });
    const long = '界'.repeat(5000);

    const preview = (await returned(processor, `${long}\nsecond line`)).sent;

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

    const preview = (await returned(processor, long)).sent;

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

    const shortLines = (await returned(processor, rows('row'))).sent;
    const noSearch = (
      await returned(processor, 'alpha beta gamma '.repeat(400), {
        tools: { fetch: {}, mastra_workspace_read_file: {} },
      })
    ).sent;

    expect(shortLines).not.toContain('split');
    expect(noSearch).not.toContain('split');
  });

  it('wraps lines to half of what the workspace read tool returns in one call', async () => {
    const processor = new ToolResultTruncationProcessor({ maxTokens: 5000, storage: 'workspace' });
    const smallReads = localWorkspace({ tools: { mastra_workspace_read_file: { maxOutputTokens: 400 } } });
    const long = '界'.repeat(6000);

    const preview = (await returned(processor, long, { workspace: smallReads })).sent;

    const lines = (await saved(preview)).split('\n');
    expect(lines.join('')).toBe(long);
    expect(Math.max(...lines.map(line => estimateTokenCount(line)))).toBeLessThanOrEqual(200);
  });

  it('shows the start of the first line when the budget has no room for all of it', async () => {
    const maxTokens = 80;
    const processor = new ToolResultTruncationProcessor({ maxTokens, storage: 'workspace' });

    const preview = (await returned(processor, '界'.repeat(5000))).sent;

    expect(estimateTokenCount(preview)).toBeLessThanOrEqual(maxTokens);
    expect(preview).toMatch(/\n {5}1→界+…$/);
  });
});

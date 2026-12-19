import type { LanguageModelV2Prompt, LanguageModelV2ToolResultOutput } from '@ai-sdk/provider-v5';
import { estimateTokenCount } from 'tokenx';
import { describe, expect, it } from 'vitest';
import type { MastraDBMessage } from '../../agent/message-list';
import type { ProcessInputStepArgs, ProcessLLMRequestArgs } from '../index';
import { ToolResultTruncationProcessor } from './tool-result-truncation';
import type { ToolResultTruncationProcessorOptions } from './tool-result-truncation';

/**
 * The scenario suite (`tool-result-truncation.scenario.test.ts`) covers the processor inside a
 * real agent loop. These cases cover the line layout and paging edge cases a model can hit.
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
function runStep(
  options: ToolResultTruncationProcessorOptions,
  output: LanguageModelV2ToolResultOutput,
  step: { activeTools?: string[]; toolChoice?: ProcessInputStepArgs['toolChoice'] } = {},
) {
  const processor = new ToolResultTruncationProcessor(options);
  const state: Record<string, unknown> = {};
  const stepResult = processor.processInputStep({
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
  const request = processor.processLLMRequest({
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
    const { output, read } = runStep({ maxTokens, previewLines: 2 }, { type: 'text', value: original });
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
    const { read } = runStep({ maxTokens }, { type: 'text', value: original });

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
    const { read } = runStep({ maxTokens: 40 }, { type: 'text', value });

    expect(await read({ pattern: 'needle' })).toBe(`1   ${'x'.repeat(77)}NEE\nEnd of matches.`);
  });

  it('finds a search term that runs across several soft wraps', async () => {
    // Line width is 80 characters, so the 170-character token runs from line 1 into line 4.
    const token = 'A1b2C3d4E5'.repeat(17);
    const value = `${'x'.repeat(77)}${token}${'y'.repeat(400)}`;
    const { read } = runStep({ maxTokens: 40 }, { type: 'text', value });

    expect(await read({ pattern: token.toLowerCase() })).toBe(`1   ${'x'.repeat(77)}A1b\nEnd of matches.`);
  });

  it('shows the numbers and strings of JSON text exactly as the tool wrote them', async () => {
    // 9007199254740993 is past the largest integer a JS number holds exactly: parsing rounds it.
    const rows = Array.from(
      { length: 200 },
      (_, i) => `{"id":${9007199254740993n + BigInt(i)},"price":1.50,"rate":1E+2,"name":"caf\\u00e9 ${i}"}`,
    );
    const value = `[\n  ${rows.join(',\n  ')}\n]`;
    const { output, read } = runStep({ maxTokens: 100, previewLines: 2 }, { type: 'text', value });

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
    const { output, read } = runStep({ maxTokens }, { type: 'text', value: original });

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
    const { read } = runStep({ maxTokens: 40 }, { type: 'text', value });

    const matches = (await read({ pattern })).split('\n');
    expect(matches.pop()).toBe('End of matches.');
    expect(matches.map(lineNumber)).toEqual([2]);
  });

  it('pages search matches and says when more remain', async () => {
    const value = Array.from({ length: 300 }, (_, i) => `row ${i}`).join('\n');
    const { read } = runStep({ maxTokens: 50 }, { type: 'text', value });

    expect(await read({ pattern: 'row 29', limit: 2 })).toBe('30   row 29\n291   row 290\nNext offset=292');
    expect(await read({ pattern: 'row 29', offset: 299, limit: 2 })).toBe(
      '299   row 298\n300   row 299\nEnd of matches.',
    );
  });

  it('refuses a search pattern over 1000 characters', () => {
    const { tools } = runStep({ maxTokens: 50 }, { type: 'text', value: 'row\n'.repeat(300) });
    const schema = (tools!.readToolResult as { inputSchema: { safeParse: (input: unknown) => { success: boolean } } })
      .inputSchema;

    expect(schema.safeParse({ toolCallId: 'call_1', pattern: 'a'.repeat(1000) }).success).toBe(true);
    expect(schema.safeParse({ toolCallId: 'call_1', pattern: 'a'.repeat(1001) }).success).toBe(false);
  });

  it('still returns one line a page when the budget is too small for any line', async () => {
    const rows = Array.from({ length: 30 }, (_, i) => `row ${i}`);
    const maxTokens = 5;
    const { read } = runStep({ maxTokens }, { type: 'text', value: rows.join('\n') });

    const { pages, logical } = await pageThrough(read);
    expect(pages[0]).toBe('1   row 0\nNext offset=2');
    expect(estimateTokenCount(pages[0]!)).toBeGreaterThan(maxTokens);
    expect(pages).toHaveLength(30);
    expect(logical).toEqual(rows);
  });

  it('keeps a large error result an error', () => {
    const { output } = runStep({ maxTokens: 50 }, { type: 'error-text', value: 'stack frame\n'.repeat(200) });

    expect(output.type).toBe('error-text');
    expect(output.value).toMatch(/^Use readToolResult with toolCallId="call_1" and optional pattern\. Lines: 201\n/);
  });

  it('offers no pattern when search is off', () => {
    const { output, tools } = runStep(
      { maxTokens: 50, enableSearch: false },
      { type: 'text', value: 'row\n'.repeat(300) },
    );

    expect(output.value).toMatch(/^Use readToolResult with toolCallId="call_1"\. Lines: 301\n/);
    const schema = (tools!.readToolResult as { inputSchema: { shape: Record<string, unknown> } }).inputSchema;
    expect(Object.keys(schema.shape)).toEqual(['toolCallId', 'offset', 'limit']);
  });

  it('answers RESULT_UNAVAILABLE for a tool call it did not truncate', async () => {
    const { read } = runStep({ maxTokens: 50 }, { type: 'text', value: 'row\n'.repeat(300) });

    expect(await read({ toolCallId: 'call_unknown' })).toMatch(/^RESULT_UNAVAILABLE/);
  });

  it('sends the full result when the model cannot call the reader', () => {
    const value = 'row\n'.repeat(300);

    expect(runStep({ maxTokens: 50 }, { type: 'text', value }, { toolChoice: 'none' }).output).toEqual({
      type: 'text',
      value,
    });
    expect(
      runStep({ maxTokens: 50 }, { type: 'text', value }, { toolChoice: { type: 'tool', toolName: 'fetch' } }).output,
    ).toEqual({ type: 'text', value });
  });
});

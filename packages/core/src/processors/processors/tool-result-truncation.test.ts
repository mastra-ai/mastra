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

describe('ToolResultTruncationProcessor', () => {
  it('lets the model page a long log back exactly, with no page over budget', async () => {
    // Long lines, emoji that land on wrap boundaries, blank lines and CRLF endings.
    const original = Array.from({ length: 60 }, (_, i) =>
      i % 7 === 0 ? '' : `${i}: ${'🙂 status ok, '.repeat(i % 3 === 0 ? 40 : 2)}end`,
    ).join('\r\n');
    const maxTokens = 120;
    const { output, read } = runStep({ maxTokens, previewLines: 2 }, { type: 'text', value: original });
    expect(output.type).toBe('text');

    const logical: string[] = [];
    let offset = 1;
    for (let pages = 0; pages < 500; pages++) {
      const page = await read({ offset, limit: 200 });
      expect(estimateTokenCount(page)).toBeLessThanOrEqual(maxTokens);
      // A wrap must never split an emoji into lone surrogates the provider cannot encode.
      expect(page.isWellFormed()).toBe(true);
      const lines = page.split('\n');
      const footer = lines.pop()!;
      for (const line of lines) {
        expect(lineNumber(line)).toBe(offset++);
        if (/^\d+\+/.test(line)) logical[logical.length - 1] += lineText(line);
        else logical.push(lineText(line));
      }
      if (footer === 'End of result.') break;
      expect(footer).toBe(`Next offset=${offset}`);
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

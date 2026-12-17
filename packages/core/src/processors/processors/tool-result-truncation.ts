import type { LanguageModelV2Prompt, LanguageModelV2ToolResultOutput } from '@ai-sdk/provider-v5';
import { estimateTokenCount } from 'tokenx';
import { z } from 'zod/v4';
import type { MastraDBMessage } from '../../agent/message-list';
import { createTool } from '../../tools';
import type { ProcessInputStepArgs, ProcessLLMRequestArgs, ProcessLLMRequestResult, Processor } from '../index';

/** Name of the tool this processor adds so the model can read truncated tool results. */
export const READ_TOOL_RESULT_TOOL_NAME = 'readToolResult';

/** Most lines a `readToolResult` page can ask for. A page is also capped by `maxTokens`. Without `limit` there is no cap. */
const MAX_PAGE_LINES = 200;

/** Tokens held back for the footer (`Next offset=…`, `End of matches.`) when filling a page. */
const FOOTER_TOKEN_RESERVE = 12;

export interface ToolResultTruncationProcessorOptions {
  /**
   * Token budget for one tool result in the prompt. A result over it is replaced with a
   * preview, and the model reads the rest with `readToolResult`. Each `readToolResult` page
   * stays within the same budget. A read without `limit` returns everything from `offset` on.
   * @default 2000
   */
  maxTokens?: number;
  /**
   * Lines of a truncated result shown in its preview, subject to `maxTokens`.
   * @default 20
   */
  previewLines?: number;
  /**
   * Let `readToolResult` filter a result by a case-insensitive literal `pattern`.
   * @default true
   */
  enableSearch?: boolean;
}

/** One numbered line of a truncated result. `continued` marks a soft wrap of the line before it. */
type ResultLine = { text: string; continued: boolean };

type TruncationState = {
  /**
   * Lines of each result truncated in this step's prompt, by tool call id. Set when this step
   * added the reader, filled by `processLLMRequest`, read by that step's reader.
   */
  results?: Map<string, ResultLine[]>;
};

/**
 * Keeps large tool results out of the prompt. A tool result over `maxTokens` is replaced, in the
 * prompt sent to the model only, with a numbered preview of its first lines. The model reads the
 * rest with a `readToolResult` tool this processor adds, by line offset or by a literal search.
 * Leaving out `limit` reads every line from `offset` to the end in one call.
 *
 * The reader sees the value the model would have seen: after redaction and `toModelOutput`. The
 * app, the stream and stored history keep the full original result.
 *
 * Lines are held in memory for the current step only and need no sandbox or external store.
 *
 * @example
 * ```ts
 * const agent = new Agent({
 *   // ...
 *   tools: { queryDatabase },
 *   inputProcessors: [new ToolResultTruncationProcessor({ maxTokens: 300, previewLines: 3 })],
 * });
 * ```
 */
export class ToolResultTruncationProcessor implements Processor<'tool-result-truncation'> {
  readonly id = 'tool-result-truncation';
  readonly name = 'ToolResultTruncationProcessor';
  readonly description = 'Replaces large tool results in the prompt with a preview the model can page through';

  private readonly maxTokens: number;
  private readonly previewLines: number;
  private readonly enableSearch: boolean;
  /** Longest line, in characters, before it is soft-wrapped. Keeps any single line well within the page budget. */
  private readonly lineWidth: number;

  constructor(options: ToolResultTruncationProcessorOptions = {}) {
    const maxTokens = options.maxTokens ?? 2000;
    const previewLines = options.previewLines ?? 20;
    if (!Number.isInteger(maxTokens) || maxTokens < 1) {
      throw new Error(`ToolResultTruncationProcessor: maxTokens must be a positive integer, got ${maxTokens}`);
    }
    if (!Number.isInteger(previewLines) || previewLines < 1) {
      throw new Error(`ToolResultTruncationProcessor: previewLines must be a positive integer, got ${previewLines}`);
    }
    this.maxTokens = maxTokens;
    this.previewLines = previewLines;
    this.enableSearch = options.enableSearch ?? true;
    this.lineWidth = Math.min(2000, Math.max(40, maxTokens * 2));
  }

  processInputStep({ messages, tools, activeTools, toolChoice, state }: ProcessInputStepArgs) {
    const stepState = state as TruncationState;
    // Lines from an earlier step must never leak into this one.
    stepState.results = undefined;

    if (!this.hasLargeResult(messages)) return;
    // A tool of the same name is the app's own: never shadow it.
    if (tools && READ_TOOL_RESULT_TOOL_NAME in tools) return;
    // The model must be able to call the reader, or a truncated result is lost to it.
    if (toolChoice === 'none' || (typeof toolChoice === 'object' && toolChoice?.type === 'tool')) return;

    const results = new Map<string, ResultLine[]>();
    stepState.results = results;

    return {
      // Appended last so the tool list keeps its cacheable prefix.
      tools: { ...tools, [READ_TOOL_RESULT_TOOL_NAME]: this.createReader(results) },
      ...(activeTools ? { activeTools: [...activeTools, READ_TOOL_RESULT_TOOL_NAME] } : {}),
    };
  }

  processLLMRequest({ prompt, tools, activeTools, state }: ProcessLLMRequestArgs): ProcessLLMRequestResult {
    const { results } = state as TruncationState;
    // Set only when this step added the reader, which processInputStep never does over an app tool
    // of the same name. Tools here are converted copies, so check by name.
    if (!results) return;
    // Truncate only when the model will be offered the reader: a later processor or prepareStep
    // may have removed it or left it out of activeTools.
    if (!tools || !(READ_TOOL_RESULT_TOOL_NAME in tools)) return;
    if (activeTools && !activeTools.includes(READ_TOOL_RESULT_TOOL_NAME)) return;

    let changed = false;
    const nextPrompt = prompt.map(message => {
      if (message.role !== 'tool') return message;

      let messageChanged = false;
      const content = message.content.map(part => {
        if (part.type !== 'tool-result' || part.toolName === READ_TOOL_RESULT_TOOL_NAME) return part;

        const visible = modelVisibleText(part.output);
        if (visible === undefined || estimateTokenCount(visible.serialized) <= this.maxTokens) return part;

        const lines = this.toLines(visible.value);
        results.set(part.toolCallId, lines);
        messageChanged = true;
        const isError = part.output.type === 'error-text' || part.output.type === 'error-json';
        return {
          ...part,
          output: { type: isError ? 'error-text' : 'text', value: this.preview(part.toolCallId, lines) } as const,
        };
      });

      if (!messageChanged) return message;
      changed = true;
      return { ...message, content };
    });

    return changed ? { prompt: nextPrompt as LanguageModelV2Prompt } : undefined;
  }

  /**
   * Cheap check, before the prompt is built, for a tool result that may need truncating. It reads
   * the same value the prompt will carry (the `toModelOutput` mapping when there is one), so the
   * reader is only offered when a result is likely to be over budget.
   */
  private hasLargeResult(messages: MastraDBMessage[]): boolean {
    for (const message of messages) {
      const parts = message.content?.parts;
      if (!Array.isArray(parts)) continue;
      for (const part of parts) {
        if (part.type !== 'tool-invocation') continue;
        const invocation = part.toolInvocation;
        if (invocation.state !== 'result' || invocation.toolName === READ_TOOL_RESULT_TOOL_NAME) continue;
        const modelOutput = (part.providerMetadata?.mastra as { modelOutput?: unknown } | undefined)?.modelOutput;
        const value = modelOutput ?? invocation.result;
        const serialized = typeof value === 'string' ? value : safeStringify(value);
        if (serialized && estimateTokenCount(serialized) > this.maxTokens) return true;
      }
    }
    return false;
  }

  private createReader(results: Map<string, ResultLine[]>) {
    const search = this.enableSearch;
    const pageSchema = z.object({
      toolCallId: z.string().min(1).describe('The toolCallId shown in the truncated result preview'),
      offset: z.number().int().min(1).optional().describe('1-based line to start at. Defaults to 1'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(MAX_PAGE_LINES)
        .optional()
        .describe(
          `Most lines to return (1-${MAX_PAGE_LINES}); pages also stop at a token budget. Omit to read every line from offset to the end`,
        ),
    });
    const searchSchema = pageSchema.extend({
      pattern: z
        .string()
        .min(1)
        .optional()
        .describe('Return only lines containing this text, case-insensitive. Not a regular expression'),
    });
    return createTool({
      id: READ_TOOL_RESULT_TOOL_NAME,
      description:
        'Read a tool result that was too large to show in full. ' +
        'Pass the toolCallId from its preview. ' +
        'Page with offset (1-based line) and limit; continue at the last returned line + 1. ' +
        'Leave out limit to read every line from offset to the end at once. ' +
        (search ? 'Pass pattern to list only the lines that contain it (case-insensitive literal text). ' : '') +
        'A + after a line number marks a soft wrap of the line before it.',
      // Without search the model is not offered `pattern`; its input then simply never has one.
      inputSchema: search ? searchSchema : (pageSchema as unknown as typeof searchSchema),
      execute: async input => {
        const lines = results.get(input.toolCallId);
        if (!lines) {
          return `RESULT_UNAVAILABLE: no truncated result with toolCallId="${input.toolCallId}" is available. Use a toolCallId from a truncated result preview.`;
        }
        const offset = input.offset ?? 1;
        if (offset > lines.length) {
          return `Offset ${offset} is past the end. Lines: ${lines.length}`;
        }
        return search && input.pattern
          ? this.searchPage(lines, offset, input.limit, input.pattern)
          : this.readPage(lines, offset, input.limit);
      },
    });
  }

  private preview(toolCallId: string, lines: ResultLine[]): string {
    const header =
      `Use ${READ_TOOL_RESULT_TOOL_NAME} with toolCallId="${toolCallId}"` +
      (this.enableSearch ? ' and optional pattern' : '') +
      `. Lines: ${lines.length}`;
    const indexes = this.fitPage(
      lines,
      lineIndexesFrom(0, lines.length),
      this.previewLines,
      estimateTokenCount(header),
    );
    return [header, ...indexes.map(i => renderLine(lines, i)), this.readFooter(lines, indexes)].join('\n');
  }

  private readPage(lines: ResultLine[], offset: number, limit: number | undefined): string {
    const indexes = this.fitPage(lines, lineIndexesFrom(offset - 1, lines.length), limit, 0);
    return [...indexes.map(i => renderLine(lines, i)), this.readFooter(lines, indexes)].join('\n');
  }

  private searchPage(lines: ResultLine[], offset: number, limit: number | undefined, pattern: string): string {
    const needle = pattern.toLowerCase();
    // A match may run across a soft wrap, so a line is searched together with the start of
    // its continuation. The match is reported on the line where it starts.
    const matches = function* () {
      for (let i = offset - 1; i < lines.length; i++) {
        const next = lines[i + 1];
        const overlap = next?.continued ? next.text.slice(0, needle.length - 1) : '';
        if ((lines[i]!.text + overlap).toLowerCase().includes(needle)) yield i;
      }
    };
    const indexes = this.fitPage(lines, matches(), limit, 0);
    if (indexes.length === 0) return 'No matches.';

    const last = indexes[indexes.length - 1]!;
    let more = false;
    for (const i of matches()) {
      if (i > last) {
        more = true;
        break;
      }
    }
    return [...indexes.map(i => renderLine(lines, i)), more ? `Next offset=${last + 2}` : 'End of matches.'].join('\n');
  }

  /**
   * Takes line indexes, in order, while they fit `limit` and the token budget. Always takes at
   * least one. Without `limit` it takes them all, with no token budget.
   */
  private fitPage(
    lines: ResultLine[],
    candidates: Iterable<number>,
    limit: number | undefined,
    usedTokens: number,
  ): number[] {
    if (limit === undefined) return [...candidates];
    const taken: number[] = [];
    let tokens = usedTokens + FOOTER_TOKEN_RESERVE;
    for (const i of candidates) {
      if (taken.length >= limit) break;
      const cost = estimateTokenCount(renderLine(lines, i)) + 1;
      if (taken.length > 0 && tokens + cost > this.maxTokens) break;
      taken.push(i);
      tokens += cost;
    }
    return taken;
  }

  private readFooter(lines: ResultLine[], indexes: number[]): string {
    const next = indexes.length > 0 ? indexes[indexes.length - 1]! + 1 : 0;
    return next < lines.length ? `Next offset=${next + 1}` : 'End of result.';
  }

  /** Splits a model-visible value into numbered lines, soft-wrapping any line wider than `lineWidth`. */
  private toLines(value: unknown): ResultLine[] {
    const logical = typeof value === 'string' ? textLines(value, this.lineWidth) : jsonLines(value, this.lineWidth);
    const lines: ResultLine[] = [];
    for (const line of logical) {
      wrap(line, this.lineWidth).forEach((text, i) => lines.push({ text, continued: i > 0 }));
    }
    return lines;
  }
}

/**
 * The text a tool result shows the model, and the value to split into lines. `undefined` for
 * results that cannot be shown as text, such as images.
 */
function modelVisibleText(output: LanguageModelV2ToolResultOutput): { serialized: string; value: unknown } | undefined {
  switch (output.type) {
    case 'text':
    case 'error-text':
      return { serialized: output.value, value: output.value };
    case 'json':
    case 'error-json': {
      const serialized = safeStringify(output.value);
      return serialized === undefined ? undefined : { serialized, value: output.value };
    }
    case 'content': {
      if (!output.value.every(item => item.type === 'text')) return undefined;
      const text = output.value.map(item => (item as { text: string }).text).join('\n');
      return { serialized: text, value: text };
    }
    default:
      return undefined;
  }
}

/** Lines of a text result. Text that holds a JSON object or array is laid out like a JSON result. */
function textLines(text: string, width: number): string[] {
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return jsonLines(JSON.parse(trimmed), width);
    } catch {
      // Not JSON: fall through to plain lines.
    }
  }
  return text.split(/\r?\n/);
}

/**
 * Lays out JSON one entry per line. A container that fits in `width` stays compact on one line,
 * so an array of records reads as one record per line; a wider one opens onto its own lines.
 */
function jsonLines(value: unknown, width: number): string[] {
  if (typeof value === 'string') return textLines(value, width);
  const out: string[] = [];
  const walk = (node: unknown, head: string, tail: string) => {
    const compact = safeStringify(node) ?? 'null';
    if (node === null || typeof node !== 'object' || head.length + compact.length + tail.length <= width) {
      out.push(head + compact + tail);
      return;
    }
    const isArray = Array.isArray(node);
    const entries: Array<[string | undefined, unknown]> = isArray
      ? node.map(item => [undefined, item ?? null])
      : Object.entries(node).filter(([, item]) => item !== undefined);
    if (entries.length === 0) {
      out.push(head + compact + tail);
      return;
    }
    out.push(head + (isArray ? '[' : '{'));
    entries.forEach(([key, item], i) =>
      walk(item, key === undefined ? '' : `${JSON.stringify(key)}:`, i < entries.length - 1 ? ',' : ''),
    );
    out.push((isArray ? ']' : '}') + tail);
  };
  walk(value, '', '');
  return out;
}

/** Splits a line into pieces of at most `width` characters without breaking a surrogate pair. */
function wrap(line: string, width: number): string[] {
  if (line.length <= width) return [line];
  const pieces: string[] = [];
  let start = 0;
  while (start < line.length) {
    let end = Math.min(start + width, line.length);
    const code = line.charCodeAt(end - 1);
    if (end < line.length && code >= 0xd800 && code <= 0xdbff) end -= 1;
    pieces.push(line.slice(start, end));
    start = end;
  }
  return pieces;
}

function renderLine(lines: ResultLine[], index: number): string {
  const line = lines[index]!;
  return `${index + 1}${line.continued ? '+' : ' '}  ${line.text}`;
}

function* lineIndexesFrom(start: number, end: number): Generator<number> {
  for (let i = start; i < end; i++) yield i;
}

function safeStringify(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

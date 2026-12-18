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

/** Longest `pattern` a search accepts. Bounds the work of one search over a large result. */
const MAX_PATTERN_LENGTH = 1000;

/** Tokens held back for the footer (`Next offset=…`, `End of matches.`) when filling a page. */
const FOOTER_TOKEN_RESERVE = 12;

export interface ToolResultTruncationProcessorOptions {
  /**
   * Token budget for one tool result in the prompt. A result over it is replaced with a
   * preview, and the model reads the rest with `readToolResult`. Each `readToolResult` page
   * with a `limit` stays within the same budget, except that a page always returns at least
   * one line. A read without `limit` returns everything from `offset` on.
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
  /** Longest line, in characters, before it is soft-wrapped. */
  private readonly lineWidth: number;
  /**
   * Most estimated tokens in one line: half the budget. Dense text, such as CJK or digits, costs
   * far more tokens per character, so a line of it is wrapped sooner than `lineWidth`.
   */
  private readonly lineTokens: number;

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
    this.lineTokens = Math.max(1, Math.floor(maxTokens / 2));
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
          `Most lines to return (1-${MAX_PAGE_LINES}); a page also stops at a token budget, after at least one line. Omit to read every line from offset to the end`,
        ),
    });
    const searchSchema = pageSchema.extend({
      pattern: z
        .string()
        .min(1)
        .max(MAX_PATTERN_LENGTH)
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
    // A match may run across soft wraps, so a line is searched together with as much of its
    // continuation lines as a match starting in it can reach. Everything is compared lowercased,
    // and a match counts for the line it starts in.
    const matchesFrom = function* (start: number) {
      for (let i = start; i < lines.length; i++) {
        const own = lines[i]!.text.toLowerCase();
        let text = own;
        for (let j = i + 1; text.length < own.length + needle.length - 1 && lines[j]?.continued; j++) {
          text += lines[j]!.text.toLowerCase();
        }
        const at = text.indexOf(needle);
        if (at !== -1 && at < own.length) yield i;
      }
    };
    const indexes = this.fitPage(lines, matchesFrom(offset - 1), limit, 0);
    if (indexes.length === 0) return 'No matches.';

    const last = indexes[indexes.length - 1]!;
    const more = !matchesFrom(last + 1).next().done;
    return [...indexes.map(i => renderLine(lines, i)), more ? `Next offset=${last + 2}` : 'End of matches.'].join('\n');
  }

  /**
   * Takes line indexes, in order, while they fit `limit` and the token budget. Always takes at
   * least one, so a read makes progress even when `maxTokens` is too small for any line. Without
   * `limit` it takes them all, with no token budget.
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

  /** Splits a model-visible value into numbered lines, soft-wrapping any line over `lineWidth` or `lineTokens`. */
  private toLines(value: unknown): ResultLine[] {
    const logical = typeof value === 'string' ? textLines(value, this.lineWidth) : jsonLines(value, this.lineWidth);
    const lines: ResultLine[] = [];
    for (const line of logical) {
      wrap(line, this.lineWidth, this.lineTokens).forEach((text, i) => lines.push({ text, continued: i > 0 }));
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
      // Parsed only to check that the text is JSON. The layout reads the text itself, so every
      // key, string and number reaches the model as the tool wrote it: `JSON.parse` would round
      // a large integer id.
      JSON.parse(trimmed);
      return layoutJson(trimmed, width);
    } catch {
      // Not JSON: fall through to plain lines.
    }
  }
  return text.split(/\r?\n/);
}

/** Lines of a JSON result, laid out from the text the model would have been sent. */
function jsonLines(value: unknown, width: number): string[] {
  if (typeof value === 'string') return textLines(value, width);
  const text = safeStringify(value) ?? 'null';
  try {
    return layoutJson(text, width);
  } catch {
    // Nested too deep to walk: one line, soft-wrapped.
    return [text];
  }
}

/**
 * A JSON value as written. A scalar keeps its text in `raw`; an array or object keeps its
 * `entries`, with each key as written. `size` is the length of the value without whitespace.
 */
type JsonNode = {
  size: number;
  raw?: string;
  open?: '[' | '{';
  entries?: Array<[key: string | undefined, item: JsonNode]>;
};

/**
 * Lays out JSON text one entry per line. A container that fits in `width` stays compact on one
 * line, so an array of records reads as one record per line; a wider one opens onto its own lines.
 */
function layoutJson(text: string, width: number): string[] {
  const out: string[] = [];
  const walk = (node: JsonNode, head: string, tail: string) => {
    const entries = node.entries;
    if (!entries?.length || head.length + node.size + tail.length <= width) {
      out.push(head + compactJson(node) + tail);
      return;
    }
    out.push(head + node.open);
    entries.forEach(([key, item], i) =>
      walk(item, key === undefined ? '' : `${key}:`, i < entries.length - 1 ? ',' : ''),
    );
    out.push((node.open === '[' ? ']' : '}') + tail);
  };
  walk(scanJson(text), '', '');
  return out;
}

function compactJson(node: JsonNode): string {
  if (node.raw !== undefined) return node.raw;
  const body = node.entries!.map(([key, item]) => (key === undefined ? '' : `${key}:`) + compactJson(item));
  return node.open + body.join(',') + (node.open === '[' ? ']' : '}');
}

/** Reads valid JSON text into nodes, copying every key, string and number as written. */
function scanJson(text: string): JsonNode {
  const SPACE = ' \t\n\r';
  let pos = 0;
  const skipSpace = () => {
    while (pos < text.length && SPACE.includes(text[pos]!)) pos++;
  };
  const readString = () => {
    const start = pos++;
    while (pos < text.length && text[pos] !== '"') pos += text[pos] === '\\' ? 2 : 1;
    return text.slice(start, ++pos);
  };
  const readValue = (): JsonNode => {
    skipSpace();
    const open = text[pos];
    if (open === '"') {
      const raw = readString();
      return { raw, size: raw.length };
    }
    if (open !== '[' && open !== '{') {
      const start = pos;
      while (pos < text.length && !SPACE.includes(text[pos]!) && !',]}'.includes(text[pos]!)) pos++;
      return { raw: text.slice(start, pos), size: pos - start };
    }
    const close = open === '[' ? ']' : '}';
    const entries: NonNullable<JsonNode['entries']> = [];
    let size = 2;
    pos++;
    for (skipSpace(); pos < text.length && text[pos] !== close; skipSpace()) {
      if (text[pos] === ',') {
        pos++;
        skipSpace();
        size += 1;
      }
      let key: string | undefined;
      if (open === '{') {
        key = readString();
        skipSpace();
        pos++; // the colon
        size += key.length + 1;
      }
      const item = readValue();
      entries.push([key, item]);
      size += item.size;
    }
    pos++;
    return { open, entries, size };
  };
  return readValue();
}

/**
 * Splits a line into pieces of at most `width` characters and `tokens` estimated tokens, without
 * breaking a surrogate pair.
 */
function wrap(line: string, width: number, tokens: number): string[] {
  const pieces: string[] = [];
  let start = 0;
  do {
    const end = pairBoundary(line, Math.min(start + width, line.length));
    pieces.push(...fitTokens(line.slice(start, end), tokens));
    start = end;
  } while (start < line.length);
  return pieces;
}

/** Halves `piece` until each part is within `tokens` estimated tokens. */
function fitTokens(piece: string, tokens: number): string[] {
  // The estimate is at most two tokens a character, so a short piece needs no estimate.
  if (piece.length * 2 <= tokens || estimateTokenCount(piece) <= tokens) return [piece];
  const middle = pairBoundary(piece, Math.ceil(piece.length / 2));
  // A lone surrogate pair cannot be split.
  if (middle === 0) return [piece];
  return [...fitTokens(piece.slice(0, middle), tokens), ...fitTokens(piece.slice(middle), tokens)];
}

/** `end`, moved back one character when a cut there would split a surrogate pair. */
function pairBoundary(text: string, end: number): number {
  const code = text.charCodeAt(end - 1);
  return end < text.length && code >= 0xd800 && code <= 0xdbff ? end - 1 : end;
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

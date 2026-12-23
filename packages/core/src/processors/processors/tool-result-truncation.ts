import { createHash } from 'node:crypto';
import type {
  LanguageModelV2Prompt,
  LanguageModelV2ToolResultOutput,
  LanguageModelV2ToolResultPart,
} from '@ai-sdk/provider-v5';
import { estimateTokenCount } from 'tokenx';
import { z } from 'zod/v4';
import type { MastraDBMessage } from '../../agent/message-list';
import { readModelOutput } from '../../loop/shared/steps/tool-result-commit-core';
import { RequestContext } from '../../request-context';
import { createTool } from '../../tools';
import { WORKSPACE_TOOLS } from '../../workspace/constants';
import { CompositeFilesystem } from '../../workspace/filesystem/composite-filesystem';
import { formatWithLineNumbers } from '../../workspace/line-utils';
import { DEFAULT_MAX_OUTPUT_TOKENS } from '../../workspace/tools/output-helpers';
import type { AnyWorkspace } from '../../workspace/workspace';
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
   * preview, and the model reads the rest with `readToolResult` or from a workspace file. Each
   * `readToolResult` page with a `limit` stays within the same budget, except that a page always
   * returns at least one line. A read without `limit` returns everything from `offset` on.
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
  /**
   * Where the rest of a truncated result goes.
   *
   * - `'in-memory'`: held in memory for the step. The model reads it with `readToolResult`.
   * - `'workspace'`: written to a file in the agent's workspace. The model reads it with the
   *   workspace file tools it already has, and no `readToolResult` tool is added. Throws when
   *   the agent has no workspace that can write to `directory`.
   * - `'auto'`: `'workspace'` on a step where the agent's workspace can write to `directory` and
   *   the model can call its read tool, `'in-memory'` otherwise.
   *
   * A file stays in the workspace until something deletes it, and anything that can read the
   * workspace can read it. When callers must not see each other's tool results, give each its
   * own filesystem before choosing `'workspace'` or `'auto'`.
   * @default 'in-memory'
   */
  storage?: 'auto' | 'in-memory' | 'workspace';
  /**
   * Workspace directory the result files are written to. In a workspace with mounts, name a
   * directory inside a writable mount.
   * @default 'tool-results'
   */
  directory?: string;
}

/** One numbered line of a truncated result. `continued` marks a soft wrap of the line before it. */
type ResultLine = { text: string; continued: boolean };

/** A result written to a workspace file, and the preview sent for it with these tools on offer. */
type ResultFile = { serialized: string; path: string; readTool: string; searchTool?: string; preview: string };

type TruncationState = {
  /**
   * Lines of each result truncated in this step's prompt, by tool call id. Set when this step
   * added the reader, filled by `processLLMRequest`, read by that step's reader.
   */
  results?: Map<string, ResultLine[]>;
  /**
   * The preview of each result written to a workspace file in this request, by tool call id. A
   * later step sends it again, without laying the result out again, while the result, the tools
   * on offer and the file are unchanged.
   */
  files?: Map<string, ResultFile>;
  /**
   * Whether each tool result measured in this request is over the budget, by its text. A result
   * is in the prompt of every later step, so it is measured once.
   */
  sizes?: Map<string, boolean>;
};

/** A tool result in the prompt that is over budget, with the value the model would have been sent. */
type LargeResult = { part: LanguageModelV2ToolResultPart; serialized: string; value: unknown };

/**
 * Keeps large tool results out of the prompt. A tool result over `maxTokens` is replaced, in the
 * prompt sent to the model only, with a numbered preview of its first lines.
 *
 * By default the lines are held in memory for the current step and the model reads them with a
 * `readToolResult` tool this processor adds: by line offset, to the end by leaving out `limit`,
 * or by a literal search. With `storage: 'workspace'` the result is written to a file in the
 * agent's workspace instead and the model reads it with the workspace file tools.
 *
 * Either way the model reads the value it would have seen: after redaction and `toModelOutput`.
 * The app, the stream and stored history keep the full original result.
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
  private readonly storage: NonNullable<ToolResultTruncationProcessorOptions['storage']>;
  private readonly directory: string;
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
    this.storage = options.storage ?? 'in-memory';
    this.directory = (options.directory ?? 'tool-results').replace(/\/+$/, '');
    if (!this.directory) {
      throw new Error('ToolResultTruncationProcessor: directory must not be empty');
    }
    this.lineWidth = Math.min(2000, Math.max(40, maxTokens * 2));
    this.lineTokens = Math.max(1, Math.floor(maxTokens / 2));
  }

  async processInputStep({
    messages,
    tools,
    activeTools,
    toolChoice,
    state,
    agent,
    requestContext,
  }: ProcessInputStepArgs) {
    const stepState = state as TruncationState;
    // Lines from an earlier step must never leak into this one.
    stepState.results = undefined;

    // A result in a workspace file is read with the workspace file tools: there is no reader to add.
    if (this.storage === 'workspace') return;
    if (!this.hasLargeResult(messages, stepState)) return;
    if (this.storage === 'auto') {
      const workspace = await agent?.getWorkspace({ requestContext });
      const { filesystem, readTool } = await fileAccess(workspace, requestContext, this.directory);
      if (filesystem && isOffered(readTool, tools, activeTools)) return;
    }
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

  processLLMRequest(args: ProcessLLMRequestArgs): Promise<ProcessLLMRequestResult> | ProcessLLMRequestResult {
    const { prompt, tools, activeTools, state } = args;
    // Set only when this step added the reader. Without it the result goes to a workspace file,
    // unless results are to stay in memory.
    const { results } = state as TruncationState;
    if (!results) return this.storage === 'in-memory' ? undefined : this.offloadToWorkspace(args);
    // Truncate only when the model will be offered the reader: a later processor or prepareStep
    // may have removed it or left it out of activeTools.
    if (!isOffered(READ_TOOL_RESULT_TOOL_NAME, tools, activeTools)) return;

    const previews = new Map<LanguageModelV2ToolResultPart, string>();
    for (const result of this.largeResults(prompt, [READ_TOOL_RESULT_TOOL_NAME], state)) {
      const lines = this.toLines(result);
      results.set(result.part.toolCallId, lines);
      previews.set(result.part, this.preview(result.part.toolCallId, lines));
    }
    return withPreviews(prompt, previews);
  }

  /**
   * Writes each over-budget result to a file in the step's workspace and sends the model a
   * preview that names the file and the workspace tools that read it.
   */
  private async offloadToWorkspace({
    prompt,
    tools,
    activeTools,
    workspace,
    requestContext,
    state,
  }: ProcessLLMRequestArgs): Promise<ProcessLLMRequestResult> {
    const { filesystem, readTool, grepTool, readTokens } = await fileAccess(workspace, requestContext, this.directory);
    // The model must be able to read the file, or a truncated result is lost to it.
    const canRead = isOffered(readTool, tools, activeTools);
    if (this.storage === 'auto' && !(filesystem && canRead)) return;

    // What the model reads back from a result file is never itself written to a file.
    const large = this.largeResults(prompt, [readTool, grepTool], state);
    if (large.length === 0) return;

    if (!filesystem) {
      throw new Error(
        `ToolResultTruncationProcessor: storage 'workspace' needs an agent workspace that can write to "${this.directory}"`,
      );
    }
    if (!canRead) return;
    const searchTool = isOffered(grepTool, tools, activeTools) ? grepTool : undefined;
    // A line the read tool could not return whole would be lost past its cut, so wrap it sooner.
    const lineTokens = Math.max(1, Math.min(this.lineTokens, Math.floor(readTokens / 2)));

    const stepState = state as TruncationState;
    const files = (stepState.files ??= new Map());
    const previews = new Map<LanguageModelV2ToolResultPart, string>();
    for (const result of large) {
      const { part, serialized } = result;
      let file = files.get(part.toolCallId);
      // The preview is sent again only while it is still true: same result, same tools, file in place.
      const current =
        file?.serialized === serialized &&
        file.readTool === readTool &&
        file.searchTool === searchTool &&
        (await filesystem.exists(file.path));
      if (!file || !current) {
        const logical = logicalLines(result, this.lineWidth);
        // A split falls after a space where it can, so a search of the file still finds whole words.
        const lines = logical.flatMap(line => wrap(line, this.lineWidth, lineTokens, true));
        const split = lines.length > logical.length;
        const content = lines.join('\n');
        const path = `${this.directory}/${resultFileName(part.toolName, content)}`;
        // The name carries a hash of the content, so a file that exists already holds this result.
        if (!(await filesystem.exists(path))) {
          await filesystem.writeFile(path, content, { recursive: true });
        }
        const preview = this.filePreview(path, lines, split, readTool, searchTool);
        file = { serialized, path, readTool, searchTool, preview };
        files.set(part.toolCallId, file);
      }
      previews.set(part, file.preview);
    }
    return withPreviews(prompt, previews);
  }

  /** Tool results in the prompt that are over budget, leaving out what the `readers` returned. */
  private largeResults(prompt: LanguageModelV2Prompt, readers: string[], state: TruncationState): LargeResult[] {
    const large: LargeResult[] = [];
    for (const message of prompt) {
      if (message.role !== 'tool') continue;
      for (const part of message.content) {
        if (part.type !== 'tool-result' || readers.includes(part.toolName)) continue;
        const visible = modelVisibleText(part.output);
        if (visible === undefined || !this.isOverBudget(visible.serialized, state)) continue;
        large.push({ part, ...visible });
      }
    }
    return large;
  }

  /**
   * Cheap check, before the prompt is built, for a tool result that may need truncating. It reads
   * the same value the prompt will carry (the `toModelOutput` mapping when there is one), so the
   * reader is only offered when a result is likely to be over budget.
   */
  private hasLargeResult(messages: MastraDBMessage[], state: TruncationState): boolean {
    for (const message of messages) {
      const parts = message.content?.parts;
      if (!Array.isArray(parts)) continue;
      for (const part of parts) {
        if (part.type !== 'tool-invocation') continue;
        const invocation = part.toolInvocation;
        if (invocation.state !== 'result' || invocation.toolName === READ_TOOL_RESULT_TOOL_NAME) continue;
        const value = readModelOutput(part.providerMetadata) ?? invocation.result;
        const serialized = typeof value === 'string' ? value : safeStringify(value);
        if (serialized && this.isOverBudget(serialized, state)) return true;
      }
    }
    return false;
  }

  /**
   * Whether `text` is over the token budget. The answer is kept for the request under the text
   * itself, so a result that changes is measured again and one that does not is measured once.
   */
  private isOverBudget(text: string, state: TruncationState): boolean {
    // The estimate is at most two tokens a character, so short text needs no estimate.
    if (text.length * 2 <= this.maxTokens) return false;
    const sizes = (state.sizes ??= new Map());
    let over = sizes.get(text);
    if (over === undefined) {
      over = estimateTokenCount(text) > this.maxTokens;
      sizes.set(text, over);
    }
    return over;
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
          : this.page(lines, offset, input.limit);
      },
    });
  }

  private preview(toolCallId: string, lines: ResultLine[]): string {
    const header =
      `Use ${READ_TOOL_RESULT_TOOL_NAME} with toolCallId="${toolCallId}"` +
      (this.enableSearch ? ' and optional pattern' : '') +
      `. Lines: ${lines.length}`;
    return `${header}\n${this.page(lines, 1, this.previewLines, undefined, estimateTokenCount(header))}`;
  }

  /**
   * The preview of a result written to a workspace file. Its lines are numbered like the
   * workspace read tool numbers them, so the model can carry on from the last one it saw.
   * `split` says a long line of the result was split across lines in the file.
   */
  private filePreview(
    path: string,
    lines: string[],
    split: boolean,
    readTool: string,
    searchTool: string | undefined,
  ): string {
    const header =
      `Full result saved to ${path}. Lines: ${lines.length}\n` +
      `Read it with ${readTool} (path, offset, limit)` +
      (searchTool ? ` or search it with ${searchTool}` : '') +
      '.' +
      // The search tool matches one line at a time.
      (split && searchTool ? ' Long lines are split in the file: search for one word at a time.' : '');
    const render = (shown: string[]) =>
      shown.length > 0 ? `${header}\n${formatWithLineNumbers(shown.join('\n'))}` : header;
    const fits = (shown: string[]) => estimateTokenCount(render(shown)) <= this.maxTokens;

    const shown: string[] = [];
    for (const line of lines.slice(0, this.previewLines)) {
      if (!fits([...shown, line])) break;
      shown.push(line);
    }
    // Not even the first line fits beside the header: show its start. The file holds all of it.
    const room = this.maxTokens - estimateTokenCount(header) - 4;
    if (shown.length === 0 && room > 0) {
      const start = `${fitPrefix(lines[0]!, room)}…`;
      if (fits([start])) shown.push(start);
    }
    return render(shown);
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
    return this.page(lines, offset, limit, matchesFrom);
  }

  /**
   * One page of a result: the lines from `offset` that fit `limit` and the token budget, then
   * where to carry on, or that this is the end. `matchesFrom` narrows the lines to a search's
   * matches. `usedTokens` is what the caller has already spent of the budget.
   */
  private page(
    lines: ResultLine[],
    offset: number,
    limit: number | undefined,
    matchesFrom?: (start: number) => Generator<number>,
    usedTokens = 0,
  ): string {
    const from = matchesFrom ?? ((start: number) => lineIndexesFrom(start, lines.length));
    const indexes = this.fitPage(lines, from(offset - 1), limit, usedTokens);
    // Only a search comes up empty: a read always takes a line.
    if (indexes.length === 0) return 'No matches.';

    const last = indexes[indexes.length - 1]!;
    const more = !from(last + 1).next().done;
    const end = matchesFrom ? 'End of matches.' : 'End of result.';
    return [...indexes.map(i => renderLine(lines, i)), more ? `Next offset=${last + 2}` : end].join('\n');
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

  /** Splits a result into numbered lines, soft-wrapping any line over `lineWidth` or `lineTokens`. */
  private toLines(result: LargeResult): ResultLine[] {
    return logicalLines(result, this.lineWidth).flatMap(line =>
      wrap(line, this.lineWidth, this.lineTokens).map((text, i) => ({ text, continued: i > 0 })),
    );
  }
}

/** Whether the model can call `name` on this step. Tools reach the request hook as converted copies, so check by name. */
function isOffered(
  name: string,
  tools: Record<string, unknown> | undefined,
  activeTools: string[] | undefined,
): boolean {
  return !!tools && name in tools && (!activeTools || activeTools.includes(name));
}

/**
 * Where a result file in `directory` of `workspace` would be written, and the workspace tools
 * that read it. `filesystem` is set only when the workspace can write there.
 */
async function fileAccess(
  workspace: AnyWorkspace | undefined,
  requestContext: RequestContext | undefined,
  directory: string,
) {
  // A workspace can rename its tools, so ask it what the model calls them.
  const toolsConfig = workspace?.getToolsConfig();
  const read = toolsConfig?.[WORKSPACE_TOOLS.FILESYSTEM.READ_FILE];
  // A workspace can pick its filesystem per request, for example one per user: ask it for this
  // request's, which is the one the workspace tools read from.
  const filesystem = await workspace?.resolveFilesystem({ requestContext: requestContext ?? new RequestContext() });
  // A workspace with mounts sends each path to one of them. The directory may sit outside them
  // all, or in one that is read-only.
  const target = filesystem instanceof CompositeFilesystem ? filesystem.getFilesystemForPath(directory) : filesystem;
  return {
    filesystem: filesystem && target && !target.readOnly ? filesystem : undefined,
    readTool: read?.name ?? WORKSPACE_TOOLS.FILESYSTEM.READ_FILE,
    grepTool: toolsConfig?.[WORKSPACE_TOOLS.FILESYSTEM.GREP]?.name ?? WORKSPACE_TOOLS.FILESYSTEM.GREP,
    /** Most tokens the read tool returns in one call. */
    readTokens: read?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
  };
}

/** A copy of `prompt` with each tool result in `previews` replaced by its preview. An error result stays an error. */
function withPreviews(
  prompt: LanguageModelV2Prompt,
  previews: Map<LanguageModelV2ToolResultPart, string>,
): ProcessLLMRequestResult {
  if (previews.size === 0) return;
  const next = prompt.map(message => {
    if (message.role !== 'tool' || !message.content.some(part => previews.has(part))) return message;
    const content = message.content.map(part => {
      const preview = previews.get(part);
      if (preview === undefined) return part;
      const isError = part.output.type === 'error-text' || part.output.type === 'error-json';
      return { ...part, output: { type: isError ? 'error-text' : 'text', value: preview } as const };
    });
    return { ...message, content };
  });
  return { prompt: next as LanguageModelV2Prompt };
}

/**
 * File name for a result in the workspace: the tool's name and a hash of the content. Tool call
 * ids are no use here, since some providers reuse them across threads. With the hash, two
 * different results never share a file, identical results share one, and a file that exists
 * already holds exactly this result.
 */
function resultFileName(toolName: string, content: string): string {
  const name = toolName.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
  const hash = createHash('sha256').update(content).digest('hex').slice(0, 12);
  return `${name}-${hash}.txt`;
}

/** Lines of a result before any soft wrap: text on its line breaks, JSON one entry per line. */
function logicalLines({ value, serialized }: Pick<LargeResult, 'value' | 'serialized'>, width: number): string[] {
  if (typeof value === 'string') return textLines(value, width);
  try {
    return layoutJson(serialized, width);
  } catch {
    // Nested too deep to walk: one line, soft-wrapped.
    return [serialized];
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
 * breaking a surrogate pair. With `atSpaces`, a piece ends after its last whitespace when it has
 * any in its second half, so no word is cut.
 */
function wrap(line: string, width: number, tokens: number, atSpaces = false): string[] {
  const pieces: string[] = [];
  let start = 0;
  do {
    const end = pairBoundary(line, Math.min(start + width, line.length));
    let piece = fitPrefix(line.slice(start, end), tokens);
    if (atSpaces && start + piece.length < line.length) {
      const space = piece.search(/\s\S*$/);
      if (space >= piece.length / 2) piece = piece.slice(0, space + 1);
    }
    pieces.push(piece);
    start += piece.length;
  } while (start < line.length);
  return pieces;
}

/** The start of `text`, halved until it is within `tokens` estimated tokens. */
function fitPrefix(text: string, tokens: number): string {
  // The estimate is at most two tokens a character, so a short piece needs no estimate.
  while (text.length * 2 > tokens && estimateTokenCount(text) > tokens) {
    const middle = pairBoundary(text, Math.ceil(text.length / 2));
    // One character, or a lone surrogate pair, cannot be split: it stays whole, over the budget.
    if (middle === 0 || middle === text.length) break;
    text = text.slice(0, middle);
  }
  return text;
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

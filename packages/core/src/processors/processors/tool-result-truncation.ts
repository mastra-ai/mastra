import { createHash } from 'node:crypto';
import type { LanguageModelV2ToolResultOutput } from '@ai-sdk/provider-v5';
import { estimateTokenCount } from 'tokenx';
import { z } from 'zod/v4';
import type { MastraDBMessage, MessageList } from '../../agent/message-list';
import { sortKeysDeep } from '../../agent/message-list/conversion/to-prompt';
import { RequestContext } from '../../request-context';
import { createTool } from '../../tools';
import { WORKSPACE_TOOLS } from '../../workspace/constants';
import type { WorkspaceFilesystem } from '../../workspace/filesystem';
import { CompositeFilesystem } from '../../workspace/filesystem/composite-filesystem';
import { formatWithLineNumbers } from '../../workspace/line-utils';
import { DEFAULT_MAX_OUTPUT_TOKENS } from '../../workspace/tools/output-helpers';
import type { AnyWorkspace } from '../../workspace/workspace';
import type { ProcessInputStepArgs, ProcessToolResultArgs, Processor } from '../index';

/** Name of the tool this processor adds so the model can read truncated tool results. */
export const READ_TOOL_RESULT_TOOL_NAME = 'readToolResult';

/** Most lines a `readToolResult` page can ask for. A page is also capped by `maxTokens`. Without `limit` there is no cap. */
const MAX_PAGE_LINES = 200;

/** Longest `pattern` a search accepts. Bounds the work of one search over a large result. */
const MAX_PATTERN_LENGTH = 1000;

/** Tokens held back for the footer (`Next offset=…`, `End of matches.`) when filling a page. */
const FOOTER_TOKEN_RESERVE = 12;

/** Where a truncated result's record is kept: `providerMetadata.mastra.toolResultTruncation`. */
const SAVED_KEY = 'toolResultTruncation';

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
   * Where the model reads the rest of a truncated result from.
   *
   * - `'in-memory'`: from the result in the message history, with `readToolResult`. Nothing is
   *   written anywhere else.
   * - `'workspace'`: from a file in the agent's workspace, with the workspace file tools it
   *   already has. No `readToolResult` tool is added. Throws when the agent has no workspace that
   *   can write to `directory`.
   * - `'auto'`: `'workspace'` for a result whose step has a workspace that can write to
   *   `directory` and a model that can call its read tool, `'in-memory'` otherwise.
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

/** The text a tool result shows the model. `json` says it is JSON, to be laid out one entry per line. */
type Visible = { text: string; json: boolean };

/**
 * What is saved beside a truncated result, so the rest can be read back on any later step or
 * turn exactly as the preview numbered it.
 */
type SavedTruncation = {
  /**
   * The tool's own `toModelOutput` value, which the preview replaced. Left out when the tool has
   * none: the result itself is then what the model would have read.
   */
  modelOutput?: unknown;
  /** The workspace file that holds the result. Left out when it is read with `readToolResult`. */
  path?: string;
  /** The width and token limit of one line when the result was laid out. */
  lineWidth: number;
  lineTokens: number;
};

type TruncationState = {
  /**
   * Names of the tools the model can call on the current step. Set by `processInputStep` and
   * read by `processToolResult`, which runs later in the same step and is not given them.
   */
  offered?: string[];
  /** Whether `readToolResult` on the current step is this processor's own. */
  reader?: boolean;
};

type ToolInvocationPart = Parameters<MessageList['updateToolInvocation']>[0];

/**
 * Keeps large tool results out of the prompt. When a tool returns a result over `maxTokens`, a
 * numbered preview of its first lines is saved as what the model reads for that result. The
 * preview is made once: every later request, in the same run or after a reload, sends it again
 * unchanged, which keeps the prompt cache.
 *
 * By default the model reads the rest with a `readToolResult` tool this processor adds: by line
 * offset, to the end by leaving out `limit`, or by a literal search. With `storage: 'workspace'`
 * the result is written to a file in the agent's workspace instead and the model reads it with
 * the workspace file tools.
 *
 * Either way the model reads the value it would have seen: after `toModelOutput`. The app, the
 * stream and stored history keep the full original result.
 *
 * Add one instance to both processor lists. `outputProcessors` is where a result is shortened
 * when its tool returns; `inputProcessors` is where the reader is offered.
 *
 * @example
 * ```ts
 * const truncation = new ToolResultTruncationProcessor({ maxTokens: 300, previewLines: 3 });
 *
 * const agent = new Agent({
 *   // ...
 *   tools: { queryDatabase },
 *   inputProcessors: [truncation],
 *   outputProcessors: [truncation],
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

  /**
   * Offers the reader. It is offered on every step, whether or not a result has been truncated
   * and whatever `toolChoice` says, so the tool list never changes during a run.
   */
  async processInputStep({
    messages,
    tools,
    activeTools,
    stepNumber,
    state,
    agent,
    requestContext,
  }: ProcessInputStepArgs) {
    const stepState = state as TruncationState;
    stepState.offered = activeTools ?? Object.keys(tools ?? {});
    stepState.reader = false;

    // A workspace may have been replaced since the last request: put back the files it lost.
    if (stepNumber === 0 && this.storage !== 'in-memory') {
      await this.restoreFiles(messages, agent, requestContext);
    }

    // With 'workspace' every result goes to a file, which the workspace file tools read. A tool
    // of the reader's name is the app's own: never shadow it.
    if (this.storage === 'workspace' || (tools && READ_TOOL_RESULT_TOOL_NAME in tools)) return;

    stepState.reader = true;
    return {
      // Appended last so the tool list keeps its cacheable prefix.
      tools: { ...tools, [READ_TOOL_RESULT_TOOL_NAME]: this.createReader(messages) },
      ...(activeTools ? { activeTools: [...activeTools, READ_TOOL_RESULT_TOOL_NAME] } : {}),
    };
  }

  /**
   * Runs once for each tool result, when its tool returns. A result over budget gets a preview,
   * saved as the result's model output: the next request and every one after it send that
   * preview. The result itself stays as the tool returned it.
   */
  async processToolResult({
    toolCallId,
    toolName,
    args,
    result,
    modelOutput,
    providerExecuted,
    messageList,
    state,
    agent,
    requestContext,
  }: ProcessToolResultArgs) {
    // Set on the step this result belongs to, when the processor is also an input processor.
    const { offered, reader } = state as TruncationState;
    if (!offered) return;
    // A provider that ran the tool reads its result back in the provider's own format. What the
    // reader returned is what the model asked to see.
    if (providerExecuted || (reader && toolName === READ_TOOL_RESULT_TOOL_NAME)) return;

    // An earlier processor may have replaced the result, for example to redact it.
    const current = committedResult(messageList, toolCallId, result);
    const visible = modelVisibleText(modelOutput, current);
    if (!visible || !this.isOverBudget(visible.text)) return;

    const file = this.storage === 'in-memory' ? undefined : await this.fileTarget(offered, agent, requestContext);
    let preview: string;
    let saved: SavedTruncation;
    if (file) {
      // What the model reads back from a result file is never itself written to a file.
      if (toolName === file.readTool || toolName === file.grepTool) return;
      const lines = toLines(visible, this.lineWidth, file.lineTokens, true);
      const content = lines.map(line => line.text).join('\n');
      const path = `${this.directory}/${resultFileName(toolName, content)}`;
      // The name carries a hash of the content, so a file that exists already holds this result.
      if (!(await file.filesystem.exists(path))) {
        await file.filesystem.writeFile(path, content, { recursive: true });
      }
      preview = this.filePreview(path, lines, file.readTool, file.searchTool);
      saved = { path, lineWidth: this.lineWidth, lineTokens: file.lineTokens };
    } else if (this.storage !== 'workspace' && reader) {
      preview = this.preview(toolCallId, toLines(visible, this.lineWidth, this.lineTokens, false));
      saved = { lineWidth: this.lineWidth, lineTokens: this.lineTokens };
    } else {
      // The model has no way to read the rest, so it gets the whole result.
      return;
    }

    const isError = isErrorOutput(modelOutput);
    messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: { state: 'result', toolCallId, toolName, args, result: current },
      providerMetadata: {
        mastra: {
          modelOutput: { type: isError ? 'error-text' : 'text', value: preview },
          [SAVED_KEY]: { ...(modelOutput === undefined ? {} : { modelOutput }), ...saved },
        },
      },
    } as ToolInvocationPart);
  }

  /**
   * Where a result file can be written and the workspace tools that read it. `undefined` when
   * the result has to stay in history: the workspace cannot write to `directory`, or the model
   * cannot call the workspace read tool on this step and the file would be lost to it.
   */
  private async fileTarget(
    offered: string[],
    agent: ProcessToolResultArgs['agent'],
    requestContext: RequestContext | undefined,
  ) {
    const workspace = await agent?.getWorkspace({ requestContext });
    const { filesystem, readTool, grepTool, readTokens } = await fileAccess(workspace, requestContext, this.directory);
    if (!filesystem) {
      if (this.storage === 'auto') return undefined;
      throw new Error(
        `ToolResultTruncationProcessor: storage 'workspace' needs an agent workspace that can write to "${this.directory}"`,
      );
    }
    if (!offered.includes(readTool)) return undefined;
    return {
      filesystem,
      readTool,
      grepTool,
      searchTool: offered.includes(grepTool) ? grepTool : undefined,
      // A line the read tool could not return whole would be lost past its cut, so wrap it sooner.
      lineTokens: Math.max(1, Math.min(this.lineTokens, Math.floor(readTokens / 2))),
    };
  }

  /**
   * Writes again each result file named in the history that the workspace no longer holds, from
   * the result kept in history. A workspace with no saved file in the history is not touched.
   */
  private async restoreFiles(
    messages: MastraDBMessage[],
    agent: ProcessInputStepArgs['agent'],
    requestContext: RequestContext | undefined,
  ) {
    const files = new Map<string, () => string | undefined>();
    for (const { part, saved } of truncatedResults(messages)) {
      if (saved.path) files.set(saved.path, () => fileContent(part, saved));
    }
    if (files.size === 0) return;

    const workspace = await agent?.getWorkspace({ requestContext });
    const { filesystem } = await fileAccess(workspace, requestContext, this.directory);
    if (!filesystem) return;
    await Promise.all(
      [...files].map(async ([path, content]) => {
        try {
          if (await filesystem.exists(path)) return;
          const text = content();
          if (text !== undefined) await filesystem.writeFile(path, text, { recursive: true });
        } catch {
          // A file that cannot be put back is not worth failing the request for: the workspace
          // read tool tells the model it is missing, and the result is still in history.
        }
      }),
    );
  }

  /** Whether `text` is over the token budget. */
  private isOverBudget(text: string): boolean {
    // The estimate is at most two tokens a character, so short text needs no estimate.
    return text.length * 2 > this.maxTokens && estimateTokenCount(text) > this.maxTokens;
  }

  /** The reader for this step. It reads the truncated results in `messages`, the history so far. */
  private createReader(messages: MastraDBMessage[]) {
    const search = this.enableSearch;
    // Lines of each result read on this step, laid out on its first read.
    const laidOut = new Map<string, ResultLine[] | undefined>();
    const linesOf = (toolCallId: string) => {
      if (!laidOut.has(toolCallId)) laidOut.set(toolCallId, savedLines(messages, toolCallId));
      return laidOut.get(toolCallId);
    };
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
        const lines = linesOf(input.toolCallId);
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
   */
  private filePreview(path: string, lines: ResultLine[], readTool: string, searchTool: string | undefined): string {
    // A long line of the result was split across lines in the file.
    const split = lines.some(line => line.continued);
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
    for (const { text } of lines.slice(0, this.previewLines)) {
      if (!fits([...shown, text])) break;
      shown.push(text);
    }
    // Not even the first line fits beside the header: show its start. The file holds all of it.
    const room = this.maxTokens - estimateTokenCount(header) - 4;
    if (shown.length === 0 && room > 0) {
      const start = `${fitPrefix(lines[0]!.text, room)}…`;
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
  const filesystem: WorkspaceFilesystem | undefined = await workspace?.resolveFilesystem({
    requestContext: requestContext ?? new RequestContext(),
  });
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

/** Each truncated tool result in `messages`, oldest first, with what was saved beside it. */
function* truncatedResults(messages: MastraDBMessage[]) {
  for (const message of messages) {
    for (const part of message.content?.parts ?? []) {
      if (part.type !== 'tool-invocation' || part.toolInvocation.state !== 'result') continue;
      const mastra = (part.providerMetadata as { mastra?: Record<string, unknown> } | undefined)?.mastra;
      const saved = mastra?.[SAVED_KEY] as SavedTruncation | undefined;
      if (saved) yield { part, saved };
    }
  }
}

/**
 * The lines of the truncated result answering `toolCallId`, laid out as they were when its
 * preview was made. `undefined` when the history holds no truncated result for that call. Some
 * providers reuse a tool call id on a later turn: the latest result wins.
 */
function savedLines(messages: MastraDBMessage[], toolCallId: string): ResultLine[] | undefined {
  let lines: ResultLine[] | undefined;
  for (const { part, saved } of truncatedResults(messages)) {
    if (part.toolInvocation.toolCallId !== toolCallId) continue;
    const visible = modelVisibleText(saved.modelOutput, part.toolInvocation.result);
    lines = visible && toLines(visible, saved.lineWidth, saved.lineTokens, saved.path !== undefined);
  }
  return lines;
}

/** The content of the workspace file of a truncated result, built again from the result. */
function fileContent(part: { toolInvocation: { result?: unknown } }, saved: SavedTruncation): string | undefined {
  const visible = modelVisibleText(saved.modelOutput, part.toolInvocation.result);
  return (
    visible &&
    toLines(visible, saved.lineWidth, saved.lineTokens, true)
      .map(line => line.text)
      .join('\n')
  );
}

/**
 * The result of `toolCallId` as it stands in the message list: what an earlier processor
 * committed for this call, otherwise `result`, the value the tool returned.
 */
function committedResult(messageList: MessageList, toolCallId: string, result: unknown): unknown {
  const messages = messageList.get.all.db();
  for (let m = messages.length - 1; m >= 0; m--) {
    const parts = messages[m]!.content?.parts ?? [];
    for (let i = parts.length - 1; i >= 0; i--) {
      const part = parts[i]!;
      if (part.type !== 'tool-invocation' || part.toolInvocation.toolCallId !== toolCallId) continue;
      // The latest part with this id is this call. An older one is another call that reused the id.
      return part.toolInvocation.state === 'result' ? part.toolInvocation.result : result;
    }
  }
  return result;
}

function isErrorOutput(modelOutput: unknown): boolean {
  const type = (modelOutput as { type?: unknown } | undefined)?.type;
  return type === 'error-text' || type === 'error-json';
}

/**
 * Splits a result into numbered lines, soft-wrapping any line over `width` characters or
 * `tokens` estimated tokens. The lines of a file are split after a space where there is one, so
 * a search of the file still finds whole words.
 */
function toLines(visible: Visible, width: number, tokens: number, inFile: boolean): ResultLine[] {
  return logicalLines(visible, width).flatMap(line =>
    wrap(line, width, tokens, inFile).map((text, i) => ({ text, continued: i > 0 })),
  );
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
function logicalLines({ text, json }: Visible, width: number): string[] {
  if (!json) return textLines(text, width);
  try {
    return layoutJson(text, width);
  } catch {
    // Nested too deep to walk: one line, soft-wrapped.
    return [text];
  }
}

/**
 * The text a tool result shows the model: its `toModelOutput` value when the tool has one,
 * otherwise the result itself. JSON is written with its keys sorted, as the prompt sends it.
 * `undefined` for results that cannot be shown as text, such as images.
 */
function modelVisibleText(modelOutput: unknown, result: unknown): Visible | undefined {
  const json = (value: unknown): Visible | undefined => {
    const text = safeStringify(sortKeysDeep(value));
    return text === undefined ? undefined : { text, json: true };
  };
  if (modelOutput === undefined) {
    return typeof result === 'string' ? { text: result, json: false } : json(result);
  }
  const output = modelOutput as LanguageModelV2ToolResultOutput;
  switch (output?.type) {
    case 'text':
    case 'error-text':
      return { text: output.value, json: false };
    case 'json':
    case 'error-json':
      return json(output.value);
    case 'content': {
      if (!output.value.every(item => item.type === 'text')) return undefined;
      return { text: output.value.map(item => (item as { text: string }).text).join('\n'), json: false };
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

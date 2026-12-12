import type { MastraDBMessage } from '@mastra/core/agent';
import type { MastraCompositeStore, MemoryStorage } from '@mastra/core/storage';
import { Memory, recallTool } from '@mastra/memory';
import type { RecallMemory } from '@mastra/memory';
import type { Plugin } from '@opencode/plugin';
import { Error as ToolError } from '@opencode/plugin/promise/tool';
import type { Result as ToolResult } from '@opencode/plugin/promise/tool';
import { isAttaching } from './attach.js';
import { messageOf, warn } from './log.js';
import { resourceIdOf } from './mirror.js';
import type { Project } from './project.js';
import { compositeStore } from './runtime.js';
import type { Cleanup, Runtime, SessionState } from './runtime.js';
import { isPluginCheckpoint } from './turn-engine.js';
import { existingMemo, readFlags } from './turn-state.js';

// Mastra's recall tool (packages/memory/src/tools/om-tools.ts), thread scope without search.
// Known limits: times are the mirror's first-seen times; mode "threads" shows "(untitled)".

const SEARCH_UNAVAILABLE =
  'Search is not available here. Use mode "messages" with a cursor taken from an observation group\'s range.';

const BROWSE_RECENT = 'Call recall without a cursor and with anchor "end" to browse the most recent messages.';

const FINAL = ' Do not call recall again in this session.';

// Replaces the derived description, which names a `threadId` field thread scope lacks.
const CURSOR_DESCRIPTION =
  'A message ID from the start or end of an observation group range. Leave it out to read this conversation from the start or end (see anchor).';

const MEMORY_KEY = 'mastra-om.recall.memory';

/** Result fields that hold the text the model reads; the rest are paging details. */
const BODY_KEYS = ['messages', 'threads', 'text', 'results', 'error'] as const;

/** Engine errors the model can act on, with the next step to append ('' when the engine gives one). */
const NOT_FOUND: ReadonlyArray<readonly [pattern: RegExp, next: string]> = [
  [/^Part index \d+ not found/, ' Call recall again with the same cursor and one of the available indices.'],
  [/has no visible content/, ''],
  [/not found|could not resolve|does not belong|no active thread/i, ` ${BROWSE_RECENT}`],
];

interface JsonSchemaSource {
  '~standard': { jsonSchema: { input(options: { target: 'draft-07' }): JsonObjectSchema } };
}

interface JsonObjectSchema {
  properties: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
}

type MastraRecallTool = ReturnType<typeof recallTool>;

/** Registers the `recall` tool; nothing when memory or recall is off. */
export async function register({ ctx, options }: Project, runtime: Runtime): Promise<Cleanup | undefined> {
  if (!options.enabled || !options.recall) return;
  const tool = recallTool(undefined, { retrievalScope: 'thread', searchEnabled: false });
  const registration = await ctx.tool.transform(editor => {
    editor.add({
      name: 'recall',
      description: tool.description,
      input: inputSchema(tool),
      // Tools default to Code Mode, reachable only through `execute` (`Options.codemode` in schema/src/tool.ts).
      options: { codemode: false },
      execute: (args: unknown, call: { sessionID: string }) => runRecall(ctx, runtime, tool, call.sessionID, args),
    });
  });
  return () => registration.dispose();
}

// OpenCode checks input against the schema before `execute`, so an `enum` miss never reaches it;
// other throws are wrapped (core/src/tool/runtime.ts).
function toolError(message: string, cause?: unknown): ToolError {
  return new ToolError(cause === undefined ? { message } : { message, error: cause });
}

// Derived from the Mastra tool so it matches the recall instructions the engine injects.
function inputSchema(tool: MastraRecallTool): JsonObjectSchema {
  const derived = (tool.inputSchema as unknown as JsonSchemaSource)['~standard'].jsonSchema.input({
    target: 'draft-07',
  });
  const schema = structuredClone(derived);
  if (schema.properties.cursor !== undefined) schema.properties.cursor.description = CURSOR_DESCRIPTION;
  return schema;
}

async function runRecall(
  ctx: Plugin.Context,
  runtime: Runtime,
  tool: MastraRecallTool,
  sessionID: string,
  args: unknown,
): Promise<ToolResult> {
  try {
    const refusal = await refusalFor(ctx, runtime, sessionID);
    if (refusal !== undefined) return { content: refusal };
    const input = isRecord(args) ? args : {};
    // Unreachable through OpenCode (`toolError`).
    if (input.mode === 'search' || input.mode === 'observations') return { content: SEARCH_UNAVAILABLE };
    const store = compositeStore(runtime);
    if (store === undefined) throw toolError('Recall failed: the memory database is not open.');
    const missing = await missingCursor(store, sessionID, input);
    if (missing !== undefined) return { content: missing };
    const memory = recallStorage(runtime, store);
    // The tool reads `context.memory` and `context.agent`, which its context type does not list.
    const context = {
      memory,
      agent: { threadId: sessionID, resourceId: resourceIdOf(sessionID) },
    } as unknown as Parameters<NonNullable<MastraRecallTool['execute']>>[1];
    const result: unknown = await tool.execute?.(input, context);
    if (isRecord(result) && result.error === true && typeof result.message === 'string') {
      throw toolError(result.message);
    }
    return render(result);
  } catch (error) {
    if (error instanceof ToolError) throw error;
    const text = messageOf(error);
    const known = NOT_FOUND.find(([pattern]) => pattern.test(text));
    if (known !== undefined) return { content: known[1] === '' ? text : `${asSentence(text)}${known[1]}` };
    warn(`Recall failed for session ${sessionID}`, error);
    throw toolError(`Recall failed: ${text}`, error);
  }
}

/**
 * The answer for a cursor this session cannot read (missing, another session's, or a plugin
 * checkpoint), found by id so the engine never scans the whole thread. One answer for all of them,
 * so the model cannot probe other sessions' ids. The colon hint only serves a pasted range.
 */
async function missingCursor(
  store: MastraCompositeStore,
  sessionID: string,
  input: Record<string, unknown>,
): Promise<string | undefined> {
  if (typeof input.cursor !== 'string' || input.mode === 'threads') return undefined;
  // Trimmed as the engine trims it.
  const cursor = input.cursor.trim();
  if (cursor === '') return undefined;
  const { messages } = await (await memoryDomain(store)).listMessagesById({ messageIds: [cursor] });
  const message = messages.find(candidate => candidate.id === cursor);
  if (message !== undefined && message.threadId === sessionID && !isPluginCheckpoint(message)) return undefined;
  const range = cursor.includes(':') ? ' If this is a range, pass one of its two message IDs.' : '';
  return `No message ${cursor} is stored for this session; a revert may have removed it. ${BROWSE_RECENT}${range}`;
}

/**
 * Why recall cannot answer, or undefined when memory manages the session. The driver's decision
 * counts only while current (a clear or an attach replaces it); session state is not created for
 * a session the plugin never served.
 */
async function refusalFor(ctx: Plugin.Context, runtime: Runtime, sessionID: string): Promise<string | undefined> {
  let managed: SessionState['managed'] | undefined;
  const memo = existingMemo(runtime, sessionID);
  if (memo?.decided) {
    const state = runtime.session(sessionID);
    if (memo.state === state && memo.decision === state.managed) managed = state.managed;
  }
  if (managed === undefined) {
    const flags = await readFlags(ctx.storage, sessionID);
    if (flags !== undefined) managed = { value: flags.managed, ...(flags.reason ? { reason: flags.reason } : {}) };
  }
  if (managed?.value === true) return undefined;
  if (managed === undefined) {
    return 'Recall is not available yet: memory has not recorded this session. Answer from the conversation as it is.';
  }
  switch (managed.reason) {
    case 'child':
      return `Recall is not available in this session: memory does not record subagent sessions.${FINAL}`;
    case 'backlog':
      if (isAttaching(runtime, sessionID)) {
        return "Recall is not available yet: memory is still reading this session's earlier messages. Answer from the conversation as it is.";
      }
      return "Recall is not available yet: memory has not read this session's earlier messages. Only the user can start that, with the /memory attach command.";
    default:
      return `Recall is not available: memory is off for this session.${FINAL}`;
  }
}

/**
 * One `Memory` per runtime, with no vector store and OM off, so it starts no background work.
 * Plugin checkpoints are dropped from `recall` reads, which the tool pages over.
 */
function recallStorage(runtime: Runtime, store: MastraCompositeStore): RecallMemory {
  const memory = runtime.shared(
    MEMORY_KEY,
    () => new Memory({ storage: store, options: { observationalMemory: false } }),
  );
  return {
    getMemoryStore: () => memoryDomain(store),
    recall: async args => {
      const result = await memory.recall(args);
      return {
        ...result,
        messages: result.messages.filter((message: MastraDBMessage) => !isPluginCheckpoint(message)),
      };
    },
    listThreads: args => memory.listThreads(args),
    getThreadById: args => memory.getThreadById(args),
  };
}

async function memoryDomain(store: MastraCompositeStore): Promise<MemoryStorage> {
  const domain = await store.getStore('memory');
  if (domain === undefined) throw new Error('The database has no memory store');
  return domain;
}

// The body text, then the paging fields as one JSON line; the recall instructions name those fields.
function render(result: unknown): ToolResult {
  const attachment = attachmentOf(result);
  if (attachment !== undefined) {
    // `FileContent` (schema/src/tool.ts); a `data:` URI is not checked against every provider.
    const file = {
      type: 'file' as const,
      uri: `data:${attachment.mime};base64,${attachment.data}`,
      mime: attachment.mime,
    };
    return { content: [{ type: 'text', text: attachment.text }, file] };
  }
  if (!isRecord(result)) return { content: String(result) };
  const key = BODY_KEYS.find(name => typeof result[name] === 'string');
  if (key === undefined) return { content: JSON.stringify(result) };
  const fields = Object.fromEntries(
    Object.entries(result).filter(([name, value]) => name !== key && value !== undefined),
  );
  const body = result[key] as string;
  return { content: Object.keys(fields).length === 0 ? body : `${body}\n\n${JSON.stringify(fields)}` };
}

// A `viewAttachment` result (`recallAttachmentView` in om-tools.ts).
function attachmentOf(result: unknown): { text: string; data: string; mime: string } | undefined {
  const content = isRecord(result) ? result.content : undefined;
  if (!Array.isArray(content) || content.length !== 2) return undefined;
  const [text, file] = content as unknown[];
  if (!isRecord(text) || typeof text.text !== 'string') return undefined;
  if (!isRecord(file) || typeof file.data !== 'string' || typeof file.mimeType !== 'string') return undefined;
  return { text: text.text, data: file.data, mime: file.mimeType };
}

// Some engine errors end without a period ("Available indices: 0, 1").
function asSentence(text: string): string {
  const trimmed = text.trimEnd();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

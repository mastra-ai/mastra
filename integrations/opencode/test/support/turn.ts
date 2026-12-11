import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { TokenCounter } from '@mastra/memory/processors';
import type { Plugin } from '@opencode/plugin';
import { parseOptions } from '../../src/config.js';
import type { ContextEvent } from '../../src/host/session-hooks.js';
import type { HookMessage, MastraDBMessage, ObservationalMemoryModel, Role } from '../../src/server/contracts.js';
import { attachBacklog } from '../../src/server/lifecycle.js';
import { createMirror } from '../../src/server/mirror.js';
import { sessionIDFrom } from '../../src/server/model.js';
import { getRuntime } from '../../src/server/runtime.js';
import type { ProcessRuntime } from '../../src/server/runtime.js';
import { register as registerSessionEnd } from '../../src/server/session-end.js';
import { createStatusStore } from '../../src/server/status.js';
import { hookDurations, register as registerTurn } from '../../src/server/turn.js';
import { scriptedModel } from './engine.js';

// Test support for the turn driver: the plugin's real runtime over a real LibSQL file in a temp
// directory, its real mirror, status store and settings, and the real `context` hook. Only
// OpenCode (a small fake context) and the Observer and Reflector models (scripted at the model
// boundary) stand in.

/** The default session model of the fake host; its window has no effect on small thresholds. */
export const MODEL = { providerID: 'anthropic', id: 'claude-sonnet' } as const;

/** One Observer or Reflector call as the model boundary saw it. */
export interface ModelCall {
  role: Role;
  /** The session id the engine's request context carried. */
  sessionID: string | undefined;
  /** Every text of the prompt the model received, joined. */
  prompt: string;
}

/** What a scripted role answers: text, or an error to throw from the model. */
export type RoleReply = string | Error | Promise<string | Error>;

export interface DriverOptions {
  messageTokens?: number;
  observationTokens?: number;
  enabled?: boolean;
  /** Sessions the fake host knows; any other id is a top-level session. */
  parents?: Record<string, string>;
  observer?: (call: number) => RoleReply;
  reflector?: (call: number) => RoleReply;
  /** Context window of {@link MODEL}. */
  contextWindow?: number;
}

export interface Driver {
  runtime: ProcessRuntime;
  ctx: Plugin.Context;
  storage: Map<string, unknown>;
  calls: ModelCall[];
  /** Runs the `context` hook on a copy of `messages` and returns the rewritten event. */
  call(sessionID: string, messages: HookMessage[], model?: ContextEvent['model']): Promise<ContextEvent>;
  /** Fires a subscribed event at the handlers the modules registered. */
  emit(type: 'session.deleted' | 'session.execution.interrupted', sessionID: string): Promise<void>;
  /** The stored units of a session, oldest first. */
  rows(sessionID: string): Promise<MastraDBMessage[]>;
  /** The step number of the hook's last call for the session. */
  lastStep(sessionID: string): number | undefined;
  close(): Promise<void>;
}

const key = Symbol.for('mastra-om');
const globals = globalThis as Record<symbol, unknown>;
let homes = 0;
const root = mkdtempSync(path.join(tmpdir(), 'mastra-om-turn-'));

/** Starts the runtime and registers the turn and session-end modules on a fake host context. */
export async function startDriver(options: DriverOptions = {}): Promise<Driver> {
  process.env.XDG_DATA_HOME = path.join(root, String(homes++));
  delete globals[key];
  const calls: ModelCall[] = [];
  const counts: Record<Role, number> = { observer: 0, reflector: 0 };
  const replies = {
    observer: options.observer ?? ((call: number) => observations(`Observer note ${call}: the user works on dates.`)),
    reflector: options.reflector ?? ((call: number) => observations(`Reflection ${call}: the user fixes dates.`, 2)),
  };

  /** A dynamic model function that records each call and answers from the role's script. */
  const roleModel = (role: Role): ObservationalMemoryModel =>
    (({ requestContext }: { requestContext: Parameters<typeof sessionIDFrom>[0] }) => {
      const sessionID = sessionIDFrom(requestContext);
      return lazyModel((prompt) => {
        calls.push({ role, sessionID, prompt });
        return Promise.resolve(replies[role](counts[role]++));
      });
    }) as unknown as ObservationalMemoryModel;

  const runtime = getRuntime(
    parseOptions({
      enabled: options.enabled ?? true,
      observation: { messageTokens: options.messageTokens ?? 5_000 },
      reflection: { observationTokens: options.observationTokens ?? 40_000 },
    }),
    { roleModel, statusStore: () => createStatusStore({ flushMs: 0 }), mirror: createMirror, attach: attachBacklog },
  );

  const storage = new Map<string, unknown>();
  const hooks: Array<(event: ContextEvent) => Promise<void> | void> = [];
  const handlers = new Map<string, (event: { data: { sessionID: string } }) => unknown>();
  const ctx = {
    location: { directory: root },
    event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
    storage: {
      get: async (name: string) => storage.get(name),
      set: async (name: string, value: unknown) => void storage.set(name, value),
      remove: async (name: string) => void storage.delete(name),
      scan: async ({ prefix }: { prefix: string }) => ({
        entries: [...storage].filter(([name]) => name.startsWith(prefix)).map(([name, value]) => ({ key: name, value })),
      }),
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, parentID: options.parents?.[sessionID] }),
      hook: async (name: string, callback: (event: ContextEvent) => Promise<void> | void) => {
        if (name === 'context') hooks.push(callback);
        return { dispose: async () => void hooks.splice(hooks.indexOf(callback), 1) };
      },
    },
    model: {
      list: async () => ({
        data: [{ ...MODEL, limit: { context: options.contextWindow ?? 1_000_000, output: 32_000 } }],
      }),
    },
  } as unknown as Plugin.Context;

  runtime.connect(ctx);
  await runtime.ready();
  await registerTurn(ctx, runtime);
  // The event hub is not driven by this fake host, so the handlers are captured by wrapping `on`.
  const on = runtime.events.on.bind(runtime.events);
  (runtime.events as { on: typeof on }).on = ((type: string, name: string, handler: never) => {
    handlers.set(type, handler);
    return on(type as never, name, handler);
  }) as typeof on;
  await registerSessionEnd(ctx, runtime);

  return {
    runtime,
    ctx,
    storage,
    calls,
    async call(sessionID, messages, model = MODEL as unknown as ContextEvent['model']) {
      const event = {
        sessionID,
        agent: 'build',
        model: { ...model },
        system: [{ type: 'text', text: 'OpenCode system prompt' }],
        messages: structuredClone(messages),
        options: {},
        tools: {},
      } as unknown as ContextEvent;
      for (const hook of hooks) await hook(event);
      return event;
    },
    async emit(type, sessionID) {
      await handlers.get(type)?.({ data: { sessionID } });
    },
    async rows(sessionID) {
      const { messages } = await runtime
        .engine(sessionID)
        .getStorage()
        .listMessages({ threadId: sessionID, perPage: false, orderBy: { field: 'createdAt', direction: 'ASC' } });
      return messages;
    },
    lastStep(sessionID) {
      return hookDurations(runtime).findLast((entry) => entry.sessionID === sessionID)?.step;
    },
    async close() {
      await runtime.dispose();
      delete globals[key];
    },
  };
}

/** Call options the scripted model reads. */
interface CallOptions {
  prompt?: Array<{ content: string | Array<{ type: string; text?: string }> }>;
  abortSignal?: AbortSignal;
}

/**
 * A model whose text comes from `next` on each call, thrown when it is an error. It gives up when
 * the call's abort signal fires, as the plugin's model shim does.
 */
function lazyModel(next: (prompt: string) => Promise<string | Error>): ObservationalMemoryModel {
  const model = scriptedModel('') as unknown as Record<string, unknown>;
  const answer = async (options: CallOptions) => {
    const signal = options.abortSignal;
    signal?.throwIfAborted();
    const aborted = new Promise<never>((_, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    const value = await Promise.race([next(promptText(options)), aborted]);
    if (value instanceof Error) throw value;
    return value;
  };
  return {
    ...model,
    doGenerate: async (options: CallOptions) => scriptedModelResult(await answer(options), 'generate'),
    doStream: async (options: CallOptions) => scriptedModelResult(await answer(options), 'stream'),
  } as unknown as ObservationalMemoryModel;
}

/** Every text of a model prompt, joined. */
function promptText(options: CallOptions): string {
  return (options.prompt ?? [])
    .flatMap((message) =>
      typeof message.content === 'string' ? [message.content] : message.content.map((part) => part.text ?? ''),
    )
    .join('\n');
}

/** The result `scriptedModel` would return for `text`. */
async function scriptedModelResult(text: string, kind: 'generate' | 'stream'): Promise<unknown> {
  const model = scriptedModel(text) as unknown as {
    doStream: (options: unknown) => Promise<unknown>;
    doGenerate: (options: unknown) => Promise<unknown>;
  };
  return kind === 'stream' ? model.doStream({}) : model.doGenerate({});
}

/** Observer output holding `fact` plus a current task, as the Observer writes it. */
export function observations(fact: string, lines = 6): string {
  const facts = Array.from({ length: lines }, (_, i) => `* 🟡 (10:0${i % 10}) ${fact} Detail ${i * 17}.`);
  return [
    '<observations>',
    ...facts,
    '</observations>',
    '<current-task>',
    '- Primary: fix the date test',
    '</current-task>',
    '<suggested-response>',
    'Run the tests again',
    '</suggested-response>',
  ].join('\n');
}

const counter = new TokenCounter();

/** Distinct text of about `tokens` tokens, labelled so tests can find it in prompts. */
export function filler(label: string, tokens: number): string {
  const words: string[] = [label];
  let text = label;
  for (let i = 0; counter.countString(text) < tokens; i += 1) {
    words.push(`${label.toLowerCase()}${i} line ${i * 7} value ${i * 13}`);
    if (i % 20 === 0) text = words.join(' ');
  }
  return words.join(' ');
}

let toolCalls = 0;

/** Builds a growing hook message list the way OpenCode adds rows during a session. */
export class Conversation {
  readonly messages: HookMessage[] = [];
  private next = 0;

  /** A new OpenCode-style id; ids ascend like OpenCode's. */
  id(prefix = 'msg'): string {
    this.next += 1;
    return `${prefix}_${String(this.next).padStart(4, '0')}`;
  }

  /** Appends a user row and returns its id. */
  user(text: string, metadata?: Record<string, unknown>): string {
    const id = this.id();
    this.messages.push({ id, role: 'user', content: [{ type: 'text', text }], ...(metadata ? { metadata } : {}) } as HookMessage);
    return id;
  }

  /** Appends an assistant row with tool calls and their results, as one model step leaves it. */
  tools(results: Array<{ name: string; output: string; error?: boolean }>, text?: string): string {
    const id = this.id();
    // Unique across conversations, as provider call ids are.
    const callIds = results.map(() => `call_${++toolCalls}`);
    this.messages.push({
      id,
      role: 'assistant',
      content: [
        ...(text === undefined ? [] : [{ type: 'text', text }]),
        ...results.map((result, index) => ({
          type: 'tool-call',
          id: callIds[index],
          name: result.name,
          input: { label: result.name },
        })),
      ],
    } as HookMessage);
    results.forEach((result, index) => {
      this.messages.push({
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            id: callIds[index],
            name: result.name,
            result: result.error
              ? { type: 'error', value: { error: { type: 'tool.execution', message: result.output }, content: [] } }
              : { type: 'text', value: result.output },
          },
        ],
      } as HookMessage);
    });
    return id;
  }

  /** Appends an assistant row with text only. */
  reply(text: string): string {
    const id = this.id();
    this.messages.push({ id, role: 'assistant', content: [{ type: 'text', text }] } as HookMessage);
    return id;
  }
}

/** Ids of the messages in a request, with `-` for id-less ones. */
export function ids(messages: HookMessage[]): string[] {
  return messages.map((message) => (message as { id?: string }).id ?? '-');
}

/** Text of a hook message's text parts. */
export function textOf(message: HookMessage | undefined): string {
  const content = (message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return '';
  return content.map((part: { type?: string; text?: string }) => (part.type === 'text' ? (part.text ?? '') : '')).join('');
}

/**
 * Problems that would make a provider reject the request: a tool result whose call is not in the
 * assistant message right before it, a call with no result, or a first message that is not a user
 * message. Empty when the request is valid.
 */
export function invalidRequest(messages: HookMessage[]): string[] {
  const problems: string[] = [];
  const first = messages.find((message) => (message as { role: string }).role !== 'system');
  if (first !== undefined && (first as { role: string }).role !== 'user') problems.push('first message is not a user message');
  let open = new Set<string>();
  for (const [index, message] of messages.entries()) {
    const { role, content } = message as { role: string; content: Array<{ type: string; id?: string; providerExecuted?: boolean }> };
    if (role === 'tool') {
      for (const part of content) {
        if (part.type === 'tool-result' && !open.delete(part.id!)) problems.push(`orphan tool result ${part.id} at ${index}`);
      }
      continue;
    }
    for (const id of open) problems.push(`tool call ${id} has no result before ${index}`);
    open = new Set();
    if (role === 'assistant') {
      const results = new Set(content.filter((part) => part.type === 'tool-result').map((part) => part.id));
      for (const part of content) if (part.type === 'tool-call' && !results.has(part.id)) open.add(part.id!);
    }
  }
  for (const id of open) problems.push(`tool call ${id} has no result at the end`);
  return problems;
}

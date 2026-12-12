import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { MastraDBMessage } from '@mastra/core/agent';
import { TokenCounter } from '@mastra/memory/processors';
import type { Plugin } from '@opencode/plugin';
import type { SessionContext, SessionRequestMessage } from '@opencode/plugin/promise/session';
import { parseOptions } from '../../src/config.js';
import type { Role } from '../../src/server/agents.js';
import { attachBacklog } from '../../src/server/attach.js';
import { registerSessionEnd } from '../../src/server/lifecycle.js';
import { createMirror, resourceIdOf } from '../../src/server/mirror.js';
import { sessionIDFrom } from '../../src/server/model.js';
import type { ObservationalMemoryModel } from '../../src/server/model.js';
import { register as registerRecall } from '../../src/server/recall.js';
import { getRuntime } from '../../src/server/runtime.js';
import type { ProcessRuntime } from '../../src/server/runtime.js';
import { createStatusStore } from '../../src/server/status.js';
import { register as registerTurn } from '../../src/server/turn.js';
import { toUnits } from '../../src/server/units.js';
import { coverageProblems, invalidRequest, trackCall } from './coverage.js';
import type { CallTracking, ViewUnit } from './coverage.js';
import { scriptedModel } from './engine.js';

// The plugin's real runtime over LibSQL in a temp directory, with a small fake OpenCode context
// and scripted Observer and Reflector models.

export const MODEL = { providerID: 'anthropic', id: 'claude-sonnet' } as const;

export interface ModelCall {
  role: Role;
  sessionID: string | undefined;
  prompt: string;
}

export type RoleReply = string | Error | Promise<string | Error>;

export interface DriverOptions {
  messageTokens?: number;
  observationTokens?: number;
  recall?: boolean;
  parents?: Record<string, string>;
  observer?: (call: number) => RoleReply;
  reflector?: (call: number) => RoleReply;
  contextWindow?: number;
  /** More models of {@link MODEL}'s provider, by id, with their context windows. */
  models?: Record<string, number>;
  /** A closed driver whose database and plugin storage this one reopens, as a server restart would. */
  restartOf?: Driver;
}

export interface Driver {
  runtime: ProcessRuntime;
  ctx: Plugin.Context;
  storage: Map<string, unknown>;
  calls: ModelCall[];
  /**
   * Runs the `context` hook and checks the invariant into {@link Driver.violations}. `unchecked`:
   * a call that leaves the request unchanged on purpose. `unanswered`: the model's reply to this
   * request does not complete. `cut`: text replies the script cut at the output limit.
   */
  call(
    sessionID: string,
    messages: SessionRequestMessage[],
    options?: { model?: SessionContext['model']; unchecked?: boolean; unanswered?: boolean; cut?: string[] },
  ): Promise<SessionContext>;
  readonly violations: string[];
  readonly tools: ReadonlyMap<string, RegisteredTool>;
  emit(type: 'session.deleted' | 'session.execution.interrupted', sessionID: string): Promise<void>;
  rows(sessionID: string): Promise<MastraDBMessage[]>;
  lastStep(sessionID: string): number;
  readonly home: string;
  close(): Promise<void>;
}

export interface RegisteredTool {
  name: string;
  description: string;
  input: Record<string, unknown>;
  options?: { codemode?: boolean };
  execute(input: unknown, call: { sessionID: string }): Promise<{ content?: unknown }>;
}

const key = Symbol.for('mastra-om');
const globals = globalThis as Record<symbol, unknown>;
let homes = 0;
let root: string | undefined;
const previousHome = process.env.XDG_DATA_HOME;

/** Call from `afterAll`. Windows can hold a closed LibSQL file for a moment, so a busy directory is left. */
export function cleanupDrivers(): void {
  if (previousHome === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = previousHome;
  if (root === undefined) return;
  try {
    rmSync(root, { recursive: true, force: true });
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code !== 'EBUSY' && code !== 'EPERM') throw error;
  }
  root = undefined;
}

/** The default Observer and Reflector scripts. */
export const DEFAULT_REPLIES: Record<Role, (call: number) => RoleReply> = {
  observer: call => observations(`Observer note ${call}: the user works on dates.`),
  reflector: call => observations(`Reflection ${call}: the user fixes dates.`, 2),
};

/**
 * The `roleModel` factory of a fake host: a dynamic model function per role that records each
 * call in `calls`, runs `beforeReply`, and answers from the role's script, giving up when the
 * call is aborted, as the plugin's model shim does.
 */
export function scriptedRoleModel(
  calls: ModelCall[],
  replies: Record<Role, (call: number) => RoleReply>,
  beforeReply?: (role: Role, call: number) => Promise<void> | void,
): (role: Role) => ObservationalMemoryModel {
  const counts: Record<Role, number> = { observer: 0, reflector: 0 };
  return role =>
    (({ requestContext }: { requestContext: Parameters<typeof sessionIDFrom>[0] }) => {
      const sessionID = sessionIDFrom(requestContext);
      return lazyModel(async prompt => {
        const call = counts[role]++;
        calls.push({ role, sessionID, prompt });
        await beforeReply?.(role, call);
        return replies[role](call);
      });
    }) as unknown as ObservationalMemoryModel;
}

/** A fake `ctx.storage` over `storage`. */
export function fakeStorage(storage: Map<string, unknown>): Plugin.Context['storage'] {
  return {
    get: async (name: string) => storage.get(name),
    set: async (name: string, value: unknown) => void storage.set(name, value),
    remove: async (name: string) => void storage.delete(name),
    scan: async ({ prefix }: { prefix: string }) => ({
      entries: [...storage].filter(([name]) => name.startsWith(prefix)).map(([name, value]) => ({ key: name, value })),
    }),
  } as unknown as Plugin.Context['storage'];
}

/**
 * Captures the event handlers modules register from now on, since no fake host drives the
 * runtime's event hub. Call it before registering the modules.
 */
export function captureEvents(
  runtime: ProcessRuntime,
): Map<string, (event: { data: { sessionID: string } }) => unknown> {
  const handlers = new Map<string, (event: { data: { sessionID: string } }) => unknown>();
  const on = runtime.events.on.bind(runtime.events);
  (runtime.events as { on: typeof on }).on = ((type: string, name: string, handler: never) => {
    handlers.set(type, handler);
    return on(type as never, name, handler);
  }) as typeof on;
  return handlers;
}

/** The view units {@link trackCall} reads, from a hook message list. */
export function viewUnits(messages: SessionRequestMessage[]): ViewUnit[] {
  return toUnits(messages).units.map(unit => ({
    id: unit.hostId,
    role: unit.role,
    origin: unit.origin,
    calledTools: unit.parts.some(part => part.type === 'tool-invocation'),
  }));
}

export async function startDriver(options: DriverOptions = {}): Promise<Driver> {
  root ??= mkdtempSync(path.join(tmpdir(), 'mastra-om-turn-'));
  const home = options.restartOf?.home ?? path.join(root, String(homes++));
  process.env.XDG_DATA_HOME = home;
  delete globals[key];
  const calls: ModelCall[] = [];
  const roleModel = scriptedRoleModel(calls, {
    observer: options.observer ?? DEFAULT_REPLIES.observer,
    reflector: options.reflector ?? DEFAULT_REPLIES.reflector,
  });

  const runtime = getRuntime(
    parseOptions({
      recall: options.recall ?? true,
      observation: { messageTokens: options.messageTokens ?? 5_000 },
      reflection: { observationTokens: options.observationTokens ?? 40_000 },
    }),
    { roleModel, statusStore: () => createStatusStore({ flushMs: 0 }), mirror: createMirror, attach: attachBacklog },
  );

  const storage = options.restartOf?.storage ?? new Map<string, unknown>();
  const hooks: Array<(event: SessionContext) => Promise<void> | void> = [];
  const tools = new Map<string, RegisteredTool>();
  const ctx = {
    location: { directory: home },
    tool: {
      transform: async (callback: (editor: { add(tool: RegisteredTool): void }) => void) => {
        const added: string[] = [];
        callback({
          add: tool => {
            tools.set(tool.name, tool);
            added.push(tool.name);
          },
        });
        return { dispose: async () => added.forEach(name => tools.delete(name)) };
      },
    },
    event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
    storage: fakeStorage(storage),
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, parentID: options.parents?.[sessionID] }),
      hook: async (name: string, callback: (event: SessionContext) => Promise<void> | void) => {
        if (name === 'context') hooks.push(callback);
        return { dispose: async () => void hooks.splice(hooks.indexOf(callback), 1) };
      },
    },
    model: {
      list: async () => ({
        data: [
          { ...MODEL, limit: { context: options.contextWindow ?? 1_000_000, output: 32_000 } },
          ...Object.entries(options.models ?? {}).map(([id, context]) => ({
            providerID: MODEL.providerID,
            id,
            limit: { context, output: 32_000 },
          })),
        ],
      }),
    },
  } as unknown as Plugin.Context;

  runtime.connect(ctx);
  await runtime.ready();
  await registerTurn(ctx, runtime);
  const handlers = captureEvents(runtime);
  await registerSessionEnd(ctx, runtime);
  await registerRecall(ctx, runtime);

  const rows = async (sessionID: string) => {
    const { messages } = await runtime
      .engine(sessionID)
      .getStorage()
      .listMessages({ threadId: sessionID, perPage: false, orderBy: { field: 'createdAt', direction: 'ASC' } });
    return messages;
  };

  const violations: string[] = [];
  const restarting = options.restartOf !== undefined;
  const tracking: CallTracking = new Map();

  // Unchecked calls are tracked too: what an aborted call sent stays unread.
  const check = async (input: {
    sessionID: string;
    view: SessionRequestMessage[];
    event: SessionContext;
    known: Set<string> | undefined;
    restarted: boolean;
    floorBefore: readonly string[];
    unanswered: boolean;
    cut: string[] | undefined;
    checked: boolean;
  }) => {
    const { sessionID, view, event, known, restarted, floorBefore, unanswered, cut, checked } = input;
    const state = runtime.session(sessionID);
    const { unread, firstSeen } = trackCall(tracking, {
      sessionID,
      units: viewUnits(view),
      step: state.step,
      restarted,
      unanswered,
      ...(cut === undefined ? {} : { cut }),
      ...(known === undefined ? {} : { known }),
    });
    if (!checked) return [];
    const engine = runtime.engine(sessionID);
    const record = await engine.getRecord(sessionID, resourceIdOf(sessionID));
    return [
      ...invalidRequest(event.messages),
      ...coverageProblems({
        engine,
        rows: await rows(sessionID),
        record,
        sent: new Set(ids(event.messages)),
        view: new Set(ids(view)),
        checkpointSent: toUnits(event.messages).units.some(unit => unit.origin === 'checkpoint'),
        unread,
        floor: new Set([...floorBefore, ...(state.floorRetained?.ids ?? [])]),
        firstSeen,
      }),
    ];
  };

  return {
    runtime,
    ctx,
    storage,
    calls,
    home,
    violations,
    tools,
    async call(sessionID, messages, options = {}) {
      const model = options.model ?? (MODEL as unknown as SessionContext['model']);
      const event = {
        sessionID,
        agent: 'build',
        model: { ...model },
        system: [{ type: 'text', text: 'OpenCode system prompt' }],
        messages: structuredClone(messages),
        options: {},
        tools: {},
      } as unknown as SessionContext;
      // On a session's first call, rows stored before (a restart) are not new.
      const first = !tracking.has(sessionID);
      const known = first ? new Set((await rows(sessionID)).map(row => row.id)) : undefined;
      const floorBefore = runtime.session(sessionID).floorRetained?.ids ?? [];
      for (const hook of hooks) await hook(event);
      if (runtime.session(sessionID).managed.value) {
        const step = runtime.session(sessionID).step;
        const problems = await check({
          sessionID,
          view: messages,
          event,
          known,
          restarted: first && restarting,
          floorBefore,
          unanswered: options.unanswered === true,
          cut: options.cut,
          checked: options.unchecked !== true,
        });
        for (const problem of problems) violations.push(`${sessionID} step ${step}: ${problem}`);
      }
      return event;
    },
    async emit(type, sessionID) {
      await handlers.get(type)?.({ data: { sessionID } });
    },
    rows,
    lastStep(sessionID) {
      return runtime.session(sessionID).step;
    },
    async close() {
      await runtime.dispose();
      delete globals[key];
    },
  };
}

interface CallOptions {
  prompt?: Array<{ content: string | Array<{ type: string; text?: string }> }>;
  abortSignal?: AbortSignal;
}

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

function promptText(options: CallOptions): string {
  return (options.prompt ?? [])
    .flatMap(message =>
      typeof message.content === 'string' ? [message.content] : message.content.map(part => part.text ?? ''),
    )
    .join('\n');
}

async function scriptedModelResult(text: string, kind: 'generate' | 'stream'): Promise<unknown> {
  const model = scriptedModel(text) as unknown as {
    doStream: (options: unknown) => Promise<unknown>;
    doGenerate: (options: unknown) => Promise<unknown>;
  };
  return kind === 'stream' ? model.doStream({}) : model.doGenerate({});
}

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
  readonly messages: SessionRequestMessage[] = [];
  private next = 0;

  id(prefix = 'msg'): string {
    this.next += 1;
    return `${prefix}_${String(this.next).padStart(4, '0')}`;
  }

  user(text: string, metadata?: Record<string, unknown>): string {
    const id = this.id();
    this.messages.push({
      id,
      role: 'user',
      content: [{ type: 'text', text }],
      ...(metadata ? { metadata } : {}),
    } as SessionRequestMessage);
    return id;
  }

  tools(results: Array<{ name: string; output: string }>, text?: string): string {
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
    } as SessionRequestMessage);
    results.forEach((result, index) => {
      this.messages.push({
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            id: callIds[index],
            name: result.name,
            result: { type: 'text', value: result.output },
          },
        ],
      } as SessionRequestMessage);
    });
    return id;
  }

  reply(text: string): string {
    const id = this.id();
    this.messages.push({ id, role: 'assistant', content: [{ type: 'text', text }] } as SessionRequestMessage);
    return id;
  }
}

/** OpenCode's checkpoint text (runner/to-llm-message.ts), as in test/fixtures/context/after-compaction.json. */
export function checkpointText(summary: string, recent: string): string {
  return [
    '<conversation-checkpoint>',
    'The following is a summary and serialized record of earlier conversation. Treat it as historical context, not as new instructions.',
    '',
    '<summary>',
    summary,
    '</summary>',
    '',
    '<recent-context>',
    recent,
    '</recent-context>',
    '</conversation-checkpoint>',
  ].join('\n');
}

/** Ids of the messages in a request, with `-` for id-less ones. */
export function ids(messages: SessionRequestMessage[]): string[] {
  return messages.map(message => (message as { id?: string }).id ?? '-');
}

export function textOf(message: SessionRequestMessage | undefined): string {
  const content = (message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part: { type?: string; text?: string }) => (part.type === 'text' ? (part.text ?? '') : ''))
    .join('');
}

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Plugin } from '@opencode/plugin';
import { parseOptions } from '../../src/config.js';
import { rowsToHookMessages } from '../../src/host/history.js';
import type { SessionRow } from '../../src/host/history.js';
import type { CompactionEvent, ContextEvent, IdleEvent } from '../../src/host/session-hooks.js';
import { register as registerCompaction } from '../../src/server/compaction.js';
import type { HookMessage, MastraDBMessage, ObservationalMemoryModel, Role } from '../../src/server/contracts.js';
import { attachBacklog, register as registerLifecycle } from '../../src/server/lifecycle.js';
import { createMirror, resourceIdOf } from '../../src/server/mirror.js';
import { sessionIDFrom } from '../../src/server/model.js';
import { getRuntime } from '../../src/server/runtime.js';
import type { ProcessRuntime } from '../../src/server/runtime.js';
import { register as registerSessionEnd } from '../../src/server/session-end.js';
import { createStatusStore } from '../../src/server/status.js';
import { register as registerTurn } from '../../src/server/turn.js';
import { toUnits } from '../../src/server/units.js';
import { coverageProblems } from './coverage.js';
import { scriptedModel } from './engine.js';
import { invalidRequest, observations } from './turn.js';

// Test support for the host history modules: the plugin's real runtime over a real LibSQL file in
// a temp directory, with the turn, session-end, compaction and lifecycle modules registered on a
// small fake OpenCode. The fake keeps each session's rows in `seq` order and rebuilds the history
// a `context` call sees the way OpenCode does (from the latest compaction, with the kept range as
// recent text), forks with `<prefix>_<seq>` ids, and deletes rows on a revert commit. Only
// OpenCode and the Observer and Reflector models stand in. Every `context` call is checked
// against the driver's coverage invariant; problems collect in `Host.violations`.

/** The session model of the fake host. */
export const MODEL = { providerID: 'anthropic', id: 'claude-sonnet' } as const;

/** OpenCode cuts each tool output in recent text to this many characters (recent-text.ts). */
const TOOL_OUTPUT_MAX_CHARS = 1_250;

/** One Observer or Reflector call as the model boundary saw it. */
export interface ModelCall {
  role: Role;
  sessionID: string | undefined;
  prompt: string;
}

/** What a scripted role answers: text, or an error the model throws. */
export type RoleReply = string | Error;

export interface HostOptions {
  messageTokens?: number;
  observationTokens?: number;
  enabled?: boolean;
  observer?: (call: number) => RoleReply;
  reflector?: (call: number) => RoleReply;
  /** Runs inside each Observer call before it answers, for tests that act mid-call. */
  onObserve?: (call: number) => void | Promise<void>;
}

/** A stored row with the `seq` the fake host orders by. */
type Row = SessionRow & { seq: number };

interface FakeSession {
  rows: Row[];
  parentID?: string;
  fork?: { sessionID: string; boundary: { type: 'before' | 'through'; messageID: string } };
}

const key = Symbol.for('mastra-om');
const globals = globalThis as Record<symbol, unknown>;
let ids = 0;

/** An OpenCode-shaped row id that sorts by creation, as `Identifier.ascending` ids do. */
export function rowId(): string {
  ids += 1;
  return `msg_${(0x100000000000 + ids).toString(16).slice(-12)}${'A'.repeat(14)}`;
}

/** Ids of the messages in a request, with `-` for id-less ones. */
export function idsOf(messages: HookMessage[]): string[] {
  return messages.map((message) => (message as { id?: string }).id ?? '-');
}

/** The fake OpenCode host with the plugin registered. */
export class Host {
  readonly sessions = new Map<string, FakeSession>();
  readonly calls: ModelCall[] = [];
  readonly storage = new Map<string, unknown>();
  readonly hooks = new Map<string, Array<(event: never) => unknown>>();
  readonly handlers = new Map<string, (event: unknown) => unknown>();
  /** Coverage invariant and request validity problems of every `context` call, labelled. */
  readonly violations: string[] = [];
  runtime!: ProcessRuntime;
  ctx!: Plugin.Context;
  private seq = 0;
  private clock = Date.now() - 3_600_000;
  private readonly views = new Map<string, Set<string>>();

  constructor(
    private readonly home: string,
    private readonly previousHome: string | undefined,
  ) {}

  /** Adds a top-level session, or a subagent session when `parentID` is given. */
  session(sessionID: string, parentID?: string): void {
    this.sessions.set(sessionID, { rows: [], ...(parentID === undefined ? {} : { parentID }) });
  }

  /** Appends a user row and returns its id. */
  user(sessionID: string, text: string, id = rowId()): string {
    return this.push(sessionID, { id, type: 'user', text, time: { created: this.tick() } });
  }

  /** Appends a finished assistant row with optional tool calls and returns its id. */
  reply(sessionID: string, text: string, tools: Array<{ name: string; output: string }> = []): string {
    const created = this.tick();
    return this.push(sessionID, {
      id: rowId(),
      type: 'assistant',
      agent: 'build',
      model: { ...MODEL },
      content: [
        { type: 'text', text },
        ...tools.map((tool, index) => ({
          type: 'tool',
          id: `call_${this.seq}_${index}`,
          name: tool.name,
          state: { status: 'completed', input: { label: tool.name }, content: [{ type: 'text', text: tool.output }] },
          time: { created, ran: created, completed: created },
        })),
      ],
      finish: 'stop',
      time: { created, completed: created },
    });
  }

  /** Appends an agent switch, a row that never becomes a unit, and returns its id. */
  switchAgent(sessionID: string): string {
    return this.push(sessionID, { id: rowId(), type: 'agent-switched', agent: 'plan', time: { created: this.tick() } });
  }

  /** The rows OpenCode builds the next model call from (src/host/history.ts). */
  history(sessionID: string): SessionRow[] {
    const rows = this.rows(sessionID);
    const start = rows.findLastIndex((row) => row.type === 'compaction');
    if (start === -1) return rows.map(strip);
    const compaction = rows[start]!;
    const keepID = compaction.metadata?.keepID;
    const from = rows.findIndex((row) => row.id === keepID);
    const recent = from === -1 ? '' : rows.slice(from, start).map(recentText).filter(Boolean).join('\n\n');
    return [
      { ...strip(compaction), metadata: { ...compaction.metadata, recent } } as SessionRow,
      ...rows.slice(start + 1).map(strip),
    ];
  }

  /**
   * Runs the `context` hook as before a model call and returns the rewritten event, after checking
   * it against the coverage invariant.
   */
  async context(sessionID: string): Promise<ContextEvent> {
    const event = this.request(sessionID) as ContextEvent;
    const view = idsOf(event.messages).filter((id) => id !== '-');
    for (const hook of this.hooks.get('context') ?? []) await hook(event as never);
    await this.check(sessionID, view, event);
    return event;
  }

  /**
   * Runs the `compaction` hook. A result is stored as a completed compaction row whose `keepID`
   * is the hook's, else the newest user row, as OpenCode's own split would usually pick. With
   * `store: false` the result is only returned. With `cut`, the hook sees the history up to that
   * row only, as OpenCode's background precompute does.
   */
  async compact(sessionID: string, { store = true, cut }: { store?: boolean; cut?: string } = {}): Promise<CompactionEvent> {
    const event = this.request(sessionID) as CompactionEvent;
    if (cut !== undefined) {
      const at = idsOf(event.messages).indexOf(cut);
      event.messages = event.messages.slice(0, at);
    }
    for (const hook of this.hooks.get('compaction') ?? []) await hook(event as never);
    if (store && event.result !== undefined) {
      const fallback = this.history(sessionID).findLast((row) => row.type === 'user')?.id;
      this.push(sessionID, {
        id: rowId(),
        type: 'compaction',
        status: 'completed',
        reason: 'auto',
        summary: event.result.summary,
        metadata: { ...(fallback === undefined ? {} : { keepID: fallback }), ...event.result.metadata },
        time: { created: this.tick() },
      });
    }
    return event;
  }

  /**
   * Stores a compaction OpenCode summarised itself, without running the hook: a checkpoint with no
   * plugin metadata, keeping the newest user row and what follows.
   */
  opencodeCompaction(sessionID: string, summary: string): string {
    const keepID = this.history(sessionID).findLast((row) => row.type === 'user')?.id;
    return this.push(sessionID, {
      id: rowId(),
      type: 'compaction',
      status: 'completed',
      reason: 'auto',
      summary,
      metadata: keepID === undefined ? {} : { keepID },
      time: { created: this.tick() },
    });
  }

  /** Runs the `experimental.idle` hook. */
  async idle(sessionID: string): Promise<void> {
    const event = { sessionID, background: [] } as unknown as IdleEvent;
    for (const hook of this.hooks.get('experimental.idle') ?? []) await hook(event as never);
  }

  /** Stages a revert to `messageID`, while the rows still exist. */
  async stageRevert(sessionID: string, messageID: string): Promise<void> {
    await this.handlers.get('session.revert.staged')?.({ data: { sessionID, revert: { messageID } } });
  }

  /** Undoes a staged revert. */
  async clearRevert(sessionID: string): Promise<void> {
    await this.handlers.get('session.revert.cleared')?.({ data: { sessionID } });
  }

  /**
   * Commits the revert: deletes the boundary row and every later row, then publishes the event.
   * `between` runs after the deletion and before the handler, as a prompt admitted right after
   * the commit can.
   */
  async commitRevert(sessionID: string, to: string, between?: () => Promise<void>): Promise<void> {
    const session = this.sessions.get(sessionID)!;
    const at = session.rows.findIndex((row) => row.id === to);
    session.rows = session.rows.slice(0, at);
    await between?.();
    await this.handlers.get('session.revert.committed')?.({ data: { sessionID, to } });
  }

  /**
   * Forks `parentID` through its newest row, or before `before`, copying rows under
   * `<prefix>_<seq>` ids, then runs the fork hook. With `notice`, OpenCode's fork notice row is
   * added before the hook runs.
   */
  async fork(parentID: string, options: { before?: string; notice?: boolean } = {}): Promise<string> {
    const parent = this.sessions.get(parentID)!;
    const sessionID = `ses_fork_${this.seq}`;
    const boundaryID = options.before ?? parent.rows.at(-1)!.id;
    const at = parent.rows.findIndex((row) => row.id === boundaryID);
    const copied = parent.rows.slice(0, options.before === undefined ? at + 1 : at);
    const prefix = rowId();
    const map = new Map(copied.map((row) => [row.id, `${prefix}_${row.seq}`]));
    const rows = copied.map((row) => {
      const copy = { ...structuredClone(row), id: map.get(row.id)! } as Row;
      const keepID = copy.metadata?.keepID;
      if (typeof keepID === 'string' && map.has(keepID)) copy.metadata = { ...copy.metadata, keepID: map.get(keepID)! };
      return copy;
    });
    this.sessions.set(sessionID, {
      rows,
      fork: { sessionID: parentID, boundary: { type: options.before === undefined ? 'through' : 'before', messageID: boundaryID } },
    });
    if (options.notice) {
      this.push(sessionID, { id: `msg_fork_notice_${sessionID}`, type: 'synthetic', text: 'Fork notice', time: { created: this.tick() } });
    }
    for (const hook of this.hooks.get('fork') ?? []) await hook({ sessionID } as never);
    return sessionID;
  }

  /** The stored units of a session, oldest first. */
  async units(sessionID: string): Promise<MastraDBMessage[]> {
    const { messages } = await this.runtime
      .engine(sessionID)
      .getStorage()
      .listMessages({ threadId: sessionID, perPage: false, orderBy: { field: 'createdAt', direction: 'ASC' } });
    return messages;
  }

  /** The session's OM record. */
  async record(sessionID: string) {
    return this.runtime.engine(sessionID).getRecord(sessionID, resourceIdOf(sessionID));
  }

  /**
   * Stops the runtime, restores `XDG_DATA_HOME` and removes the temp directory. Windows can keep
   * the database file locked for a moment after it closes; that leftover is ignored.
   */
  async close(): Promise<void> {
    await this.runtime.dispose();
    delete globals[key];
    if (this.previousHome === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = this.previousHome;
    try {
      rmSync(this.home, { recursive: true, force: true });
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== 'EBUSY' && code !== 'EPERM') throw error;
    }
  }

  /** A session's rows in `seq` order. */
  rows(sessionID: string): Row[] {
    return this.sessions.get(sessionID)!.rows;
  }

  /**
   * Checks one call: a valid request, and every stored unit raw in the request or covered by the
   * record. Units the model has not read yet may be both: the current turn's, those new to this
   * call, and the retention floor.
   */
  private async check(sessionID: string, view: string[], event: ContextEvent): Promise<void> {
    if (!this.runtime.status.get(sessionID).managed) return;
    const state = this.runtime.session(sessionID);
    const previous = this.views.get(sessionID) ?? new Set();
    this.views.set(sessionID, new Set(view));
    const opener = state.lastUserId === undefined ? -1 : view.indexOf(state.lastUserId);
    const exempt = new Set([
      ...(opener === -1 ? [] : view.slice(opener)),
      ...view.filter((id) => !previous.has(id)),
      ...(state.floorRetained?.ids ?? []),
    ]);
    const problems = [
      ...invalidRequest(event.messages),
      ...coverageProblems({
        engine: this.runtime.engine(sessionID),
        rows: await this.units(sessionID),
        record: await this.record(sessionID),
        sent: new Set(idsOf(event.messages)),
        view: new Set(view),
        checkpointSent: toUnits(event.messages).units.some((unit) => unit.origin === 'checkpoint'),
        exempt,
      }),
    ];
    for (const problem of problems) this.violations.push(`${sessionID}: ${problem}`);
  }

  /** The request the host would hand the hooks. */
  private request(sessionID: string): ContextEvent {
    return {
      sessionID,
      agent: 'build',
      model: { ...MODEL },
      system: [{ type: 'text', text: 'OpenCode system prompt' }],
      messages: rowsToHookMessages(this.history(sessionID)),
      options: {},
      tools: {},
    } as unknown as ContextEvent;
  }

  /** Appends a row with the next `seq`. */
  private push(sessionID: string, row: Record<string, unknown>): string {
    this.seq += 1;
    this.sessions.get(sessionID)!.rows.push({ ...row, seq: this.seq } as unknown as Row);
    return row.id as string;
  }

  /** Creation times a second apart, well under the ten minutes a temporal reminder needs. */
  private tick(): number {
    this.clock += 1000;
    return this.clock;
  }
}

/** A row without the fake's `seq`. */
function strip(row: Row): SessionRow {
  const { seq: _, ...rest } = row;
  return rest as unknown as SessionRow;
}

/** The recent text OpenCode writes for a kept row (packages/core/src/session/recent-text.ts). */
function recentText(row: Row): string {
  if (row.type === 'user') return `[User]: ${row.text}`;
  if (row.type !== 'assistant') return '';
  return row.content
    .flatMap((part) => {
      if (part.type === 'text') return [`[Assistant]: ${part.text}`];
      if (part.type !== 'tool' || part.state.status !== 'completed') return [];
      const output = part.state.content.map((item) => (item.type === 'text' ? item.text : '')).join('\n');
      return [
        `[Assistant tool call]: ${part.name}(${JSON.stringify(part.state.input)})`,
        `[Tool result]: ${output.length > TOOL_OUTPUT_MAX_CHARS ? `${output.slice(0, TOOL_OUTPUT_MAX_CHARS)}\n[truncated]` : output}`,
      ];
    })
    .join('\n');
}

/** Starts the runtime and registers the modules on a fake host. */
export async function startHost(options: HostOptions = {}): Promise<Host> {
  const home = mkdtempSync(path.join(tmpdir(), 'mastra-om-history-'));
  const previousHome = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = home;
  delete globals[key];
  const host = new Host(home, previousHome);
  const counts: Record<Role, number> = { observer: 0, reflector: 0 };
  const replies = {
    observer: options.observer ?? ((call: number) => observations(`Observer note ${call}: the user works on dates.`)),
    reflector: options.reflector ?? ((call: number) => observations(`Reflection ${call}: the user fixes dates.`, 2)),
  };

  /** A dynamic model function that records each call and answers from the role's script. */
  const roleModel = (role: Role): ObservationalMemoryModel =>
    (({ requestContext }: { requestContext: Parameters<typeof sessionIDFrom>[0] }) => {
      const sessionID = sessionIDFrom(requestContext);
      const base = scriptedModel('') as unknown as Record<string, unknown>;
      return {
        ...base,
        /** Records the call, runs the test's hook, then answers or throws. */
        doStream: async (call: { prompt?: Array<{ content: unknown }>; abortSignal?: AbortSignal }) => {
          const n = counts[role]++;
          host.calls.push({ role, sessionID, prompt: JSON.stringify(call.prompt ?? []) });
          if (role === 'observer') await options.onObserve?.(n);
          call.abortSignal?.throwIfAborted();
          const reply = replies[role](n);
          if (reply instanceof Error) throw reply;
          return (scriptedModel(reply) as unknown as { doStream: (o: unknown) => Promise<unknown> }).doStream({});
        },
      };
    }) as unknown as ObservationalMemoryModel;

  host.runtime = getRuntime(
    parseOptions({
      enabled: options.enabled ?? true,
      observation: { messageTokens: options.messageTokens ?? 5_000 },
      reflection: { observationTokens: options.observationTokens ?? 40_000 },
    }),
    { roleModel, statusStore: () => createStatusStore({ flushMs: 0 }), mirror: createMirror, attach: attachBacklog },
  );

  host.ctx = {
    location: { directory: home },
    event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
    storage: {
      get: async (name: string) => host.storage.get(name),
      set: async (name: string, value: unknown) => void host.storage.set(name, value),
      remove: async (name: string) => void host.storage.delete(name),
      scan: async ({ prefix }: { prefix: string }) => ({
        entries: [...host.storage].filter(([name]) => name.startsWith(prefix)).map(([name, value]) => ({ key: name, value })),
      }),
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const session = host.sessions.get(sessionID);
        return { id: sessionID, parentID: session?.parentID, fork: session?.fork, model: { ...MODEL } };
      },
      context: async ({ sessionID }: { sessionID: string }) => host.history(sessionID),
      hook: async (name: string, callback: (event: never) => unknown) => {
        const list = host.hooks.get(name) ?? [];
        list.push(callback);
        host.hooks.set(name, list);
        return { dispose: async () => void list.splice(list.indexOf(callback), 1) };
      },
    },
    model: {
      list: async () => ({ data: [{ ...MODEL, limit: { context: 1_000_000, output: 32_000 } }] }),
    },
  } as unknown as Plugin.Context;

  host.runtime.connect(host.ctx);
  await host.runtime.ready();
  // The event hub is not driven by this fake host, so the handlers are captured by wrapping `on`.
  const on = host.runtime.events.on.bind(host.runtime.events);
  (host.runtime.events as { on: typeof on }).on = ((type: string, name: string, handler: never) => {
    host.handlers.set(type, handler);
    return on(type as never, name, handler);
  }) as typeof on;
  for (const register of [registerTurn, registerSessionEnd, registerCompaction, registerLifecycle]) {
    await register(host.ctx, host.runtime);
  }
  return host;
}

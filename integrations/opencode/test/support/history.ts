import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Plugin } from '@opencode/plugin';
import { parseOptions } from '../../src/config.js';
import { rowsToHookMessages } from '../../src/host/history.js';
import type { SessionRow } from '../../src/host/history.js';
import type { CompactionEvent, ContextEvent, IdleEvent } from '../../src/host/session-hooks.js';
import { register as registerCompaction } from '../../src/server/compaction.js';
import type { HookMessage, MastraDBMessage, ObservationalMemoryModel, Role, UnitDraft } from '../../src/server/contracts.js';
import { attachBacklog, register as registerLifecycle } from '../../src/server/lifecycle.js';
import { createMirror, resourceIdOf } from '../../src/server/mirror.js';
import { sessionIDFrom } from '../../src/server/model.js';
import { commitRevert } from '../../src/server/revert.js';
import { getRuntime } from '../../src/server/runtime.js';
import type { ProcessRuntime } from '../../src/server/runtime.js';
import { register as registerSessionEnd } from '../../src/server/session-end.js';
import { createStatusStore } from '../../src/server/status.js';
import { register as registerTurn } from '../../src/server/turn.js';
import { toUnits } from '../../src/server/units.js';
import { coveredByRecord, coverageProblems, invalidRequest, unreadUnits } from './coverage.js';
import { scriptedModel } from './engine.js';
import { observations, textOf } from './turn.js';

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
  private readonly views = new Map<string, Set<string>>();
  private readonly unreads = new Map<string, Set<string>>();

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
    const start = rows.findLastIndex((row) => row.type === 'compaction' && row.status === 'completed');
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
    const view = [...event.messages];
    const state = this.runtime.session(sessionID);
    const before: CallState = { restarted: state.lastUserId === undefined, floor: state.floorRetained?.ids ?? [] };
    for (const hook of this.hooks.get('context') ?? []) await hook(event as never);
    await this.check(sessionID, view, event, before);
    return event;
  }

  /**
   * Runs the `compaction` hook. As in OpenCode, the compaction row is written as `running` before
   * the hook runs (src/host/history.ts) and completed with the result and its creation time
   * unchanged; its `keepID` is the hook's, else the newest user row, as OpenCode's own split would
   * usually pick. Without a result the running row is removed. With `store: false` the result is
   * only returned. With `cut`, the hook sees the history up to that row only and no row is
   * written, as for OpenCode's background precompute.
   */
  async compact(sessionID: string, { store = true, cut }: { store?: boolean; cut?: string } = {}): Promise<CompactionEvent> {
    const fallback = this.history(sessionID).findLast((row) => row.type === 'user')?.id;
    const event = this.request(sessionID) as CompactionEvent;
    if (cut !== undefined) {
      const at = idsOf(event.messages).indexOf(cut);
      event.messages = event.messages.slice(0, at);
    }
    const id = rowId();
    const written = store && cut === undefined;
    if (written) this.push(sessionID, { id, type: 'compaction', status: 'running', reason: 'auto', time: { created: this.tick() } });
    for (const hook of this.hooks.get('compaction') ?? []) await hook(event as never);
    if (!written) return event;
    const session = this.sessions.get(sessionID)!;
    const at = session.rows.findIndex((row) => row.id === id);
    if (event.result === undefined) {
      session.rows.splice(at, 1);
      return event;
    }
    session.rows[at] = {
      ...session.rows[at]!,
      status: 'completed',
      summary: event.result.summary,
      metadata: { ...(fallback === undefined ? {} : { keepID: fallback }), ...event.result.metadata },
    } as unknown as Row;
    return event;
  }

  /**
   * Stores a completed compaction without running the hook, keeping the newest user row and what
   * follows: by default one OpenCode summarised itself, with no plugin metadata; `metadata` adds
   * keys, such as a plugin entry copied from an earlier checkpoint.
   */
  opencodeCompaction(sessionID: string, summary: string, metadata: Record<string, unknown> = {}): string {
    const keepID = this.history(sessionID).findLast((row) => row.type === 'user')?.id;
    return this.push(sessionID, {
      id: rowId(),
      type: 'compaction',
      status: 'completed',
      reason: 'auto',
      summary,
      metadata: { ...(keepID === undefined ? {} : { keepID }), ...metadata },
      time: { created: this.tick() },
    });
  }

  /** Runs the `experimental.idle` hook. */
  async idle(sessionID: string): Promise<void> {
    const event = { sessionID, background: [] } as unknown as IdleEvent;
    for (const hook of this.hooks.get('experimental.idle') ?? []) await hook(event as never);
    // The model wrote the turn's final reply, so for the unread rule it has seen it, although no
    // call showed it yet.
    const seen = this.views.get(sessionID);
    if (seen !== undefined) {
      for (const unit of toUnits(rowsToHookMessages(this.history(sessionID))).units) seen.add(unit.hostId);
    }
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
   * Commits the revert: deletes the boundary row and every later row, then runs the commit
   * handler. `between` runs after the deletion and before the handler, as a prompt admitted right
   * after the commit can. The other options are passed to the handler (`commitRevert` in
   * src/server/revert.ts).
   */
  async commitRevert(
    sessionID: string,
    to: string,
    { between, ...options }: { between?: () => Promise<void> } & Parameters<typeof commitRevert>[4] = {},
  ): Promise<void> {
    const session = this.sessions.get(sessionID)!;
    const at = session.rows.findIndex((row) => row.id === to);
    session.rows = session.rows.slice(0, at);
    await between?.();
    await commitRevert(this.runtime, this.ctx, sessionID, to, options);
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
    // The copies are history the model read in the parent; only rows written after the fork are
    // new to the fork's first call.
    this.views.set(sessionID, new Set(toUnits(rowsToHookMessages(this.history(sessionID))).units.map((unit) => unit.hostId)));
    this.unreads.set(sessionID, new Set());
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
   * Checks one call: a valid request, the turn driver's coverage invariant
   * (test/support/coverage.ts), and the stronger rule for a plugin checkpoint in
   * {@link checkpointProblems}.
   */
  private async check(sessionID: string, view: HookMessage[], event: ContextEvent, before: CallState): Promise<void> {
    const state = this.runtime.session(sessionID);
    const units = toUnits(view).units;
    const unread = unreadUnits({
      units: units.map((unit) => ({
        id: unit.hostId,
        role: unit.role,
        origin: unit.origin,
        calledTools: unit.parts.some((part) => part.type === 'tool-invocation'),
      })),
      previous: this.views.get(sessionID),
      previousUnread: this.unreads.get(sessionID),
      step: state.step,
      restarted: before.restarted,
    });
    this.views.set(sessionID, new Set(units.map((unit) => unit.hostId)));
    this.unreads.set(sessionID, unread);
    // Views are tracked from the first call, so a session that becomes managed later (attach, a
    // fork) knows which units its earlier calls already sent.
    if (!this.runtime.status.get(sessionID).managed) return;
    const rows = await this.units(sessionID);
    const record = await this.record(sessionID);
    const problems = [
      ...invalidRequest(event.messages),
      ...coverageProblems({
        engine: this.runtime.engine(sessionID),
        rows,
        record,
        sent: new Set(idsOf(event.messages)),
        view: new Set(units.map((unit) => unit.hostId)),
        checkpointSent: toUnits(event.messages).units.some((unit) => unit.origin === 'checkpoint'),
        unread,
        floor: new Set([...before.floor, ...(state.floorRetained?.ids ?? [])]),
      }),
      ...checkpointProblems({ rows, record, view: units, sent: event.messages }),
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

  /**
   * Creation times on the wall clock, as OpenCode stamps rows when it writes them (rows written in
   * the same millisecond share it); the mirror stamps units on the same clock when a call first
   * shows them.
   */
  private tick(): number {
    return Date.now();
  }
}

/** The driver's state before a call, which the unread rule and the floor need. */
interface CallState {
  restarted: boolean;
  floor: readonly string[];
}

/** The first characters of a text, enough to find it rendered elsewhere. */
function head(text: string): string {
  return text.slice(0, 60);
}

/**
 * The stronger rule for a plugin checkpoint, which the driver's coverage check cannot see because
 * it only knows stored units: every stored unit the sent checkpoint stands in for (older than the
 * checkpoint and outside the hook's view) is either rendered in the checkpoint's text or covered
 * by the record, and the request the checkpoint carries is in the request while its turn is open
 * (no newer user unit in view).
 */
export function checkpointProblems(input: {
  rows: MastraDBMessage[];
  record: Parameters<typeof coveredByRecord>[1];
  view: UnitDraft[];
  sent: HookMessage[];
}): string[] {
  const { rows, record, view, sent } = input;
  const problems: string[] = [];
  const inView = new Set(view.map((unit) => unit.hostId));
  const sentText = sent.map((message) => textOf(message)).join('\n');
  for (const message of sent) {
    const own = (message as { metadata?: Record<string, { cursor?: unknown; request?: unknown }> }).metadata?.['mastra-om'];
    if (typeof own?.cursor !== 'number') continue;
    const id = (message as { id?: string }).id;
    const text = textOf(message);
    const stored = rows.find((row) => row.id === id);
    const at = stored === undefined ? Number.POSITIVE_INFINITY : new Date(stored.createdAt).getTime();
    for (const row of rows) {
      if (row.id === id || inView.has(row.id) || new Date(row.createdAt).getTime() >= at) continue;
      if (typeof (row.content.metadata as Record<string, { cursor?: unknown }> | undefined)?.['mastra-om']?.cursor === 'number') continue;
      if (coveredByRecord(row, record)) continue;
      const first = row.content.parts.find((part) => part.type === 'text') as { text: string } | undefined;
      if (first === undefined || !text.includes(head(first.text))) {
        problems.push(`unit ${row.id} behind checkpoint ${id} is neither in its text nor observed`);
      }
    }
    const opener = view.findIndex((unit) => unit.hostId === id);
    const open = !view.slice(opener + 1).some((unit) => unit.origin === 'user');
    if (typeof own.request === 'string' && open && !sentText.includes(head(own.request))) {
      problems.push(`checkpoint ${id} carries a request the model does not receive`);
    }
  }
  return problems;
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

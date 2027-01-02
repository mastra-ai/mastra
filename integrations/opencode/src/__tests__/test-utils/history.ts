import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { MastraDBMessage } from '@mastra/core/agent';
import type { Plugin } from '@opencode/plugin';
import type {
  SessionCompaction,
  SessionContext,
  SessionIdle,
  SessionRequestMessage,
} from '@opencode/plugin/promise/session';
import { parseOptions } from '../../config.js';
import { attachBacklog } from '../../server/attach.js';
import { register as registerCompaction } from '../../server/compaction.js';
import { rowsToHookMessages } from '../../server/history.js';
import type { SessionRow } from '../../server/history.js';
import { register as registerLifecycle, registerSessionEnd } from '../../server/lifecycle.js';
import { createMirror, resourceIdOf } from '../../server/mirror.js';
import { createProject } from '../../server/project.js';
import type { Project } from '../../server/project.js';
import { commitRevert } from '../../server/revert.js';
import { getRuntime } from '../../server/runtime.js';
import type { ProcessRuntime } from '../../server/runtime.js';
import { createStatusStore } from '../../server/status.js';
import { register as registerTurn } from '../../server/turn.js';
import { toUnits } from '../../server/units.js';
import type { UnitDraft } from '../../server/units.js';
import { coveredByRecord, coverageProblems, invalidRequest, trackCall } from './coverage.js';
import type { CallTracking } from './coverage.js';
import {
  captureEvents,
  DEFAULT_REPLIES,
  fakeStorage,
  ids as idsOf,
  MODEL,
  scriptedRoleModel,
  textOf,
  viewUnits,
} from './turn.js';
import type { ModelCall, RoleReply } from './turn.js';

// A fake OpenCode for the host history modules over the plugin's real runtime and LibSQL. It keeps
// rows in `seq` order, rebuilds each request from the latest compaction as OpenCode does, forks
// with `<prefix>_<seq>` ids and deletes rows on a revert commit. Every `context` call is checked
// against the coverage invariant; problems collect in `Host.violations`.

/** packages/core/src/session/recent-text.ts */
const TOOL_OUTPUT_MAX_CHARS = 1_250;

export interface HostOptions {
  messageTokens?: number;
  enabled?: boolean;
  observer?: (call: number) => RoleReply;
  onObserve?: (call: number) => void | Promise<void>;
}

type Row = SessionRow & { seq: number };

interface FakeSession {
  rows: Row[];
  parentID?: string;
  fork?: { sessionID: string; boundary: { type: 'before' | 'through'; messageID: string } };
}

const key = Symbol.for('mastra-om');
const globals = globalThis as Record<symbol, unknown>;
let ids = 0;

/** Sorts by creation, as `Identifier.ascending` ids do. */
function rowId(): string {
  ids += 1;
  return `msg_${(0x100000000000 + ids).toString(16).slice(-12)}${'A'.repeat(14)}`;
}

export class Host {
  readonly sessions = new Map<string, FakeSession>();
  readonly calls: ModelCall[] = [];
  readonly storage = new Map<string, unknown>();
  readonly hooks = new Map<string, Array<(event: never) => unknown>>();
  handlers!: ReturnType<typeof captureEvents>;
  readonly violations: string[] = [];
  runtime!: ProcessRuntime;
  ctx!: Plugin.Context;
  project!: Project;
  private seq = 0;
  private readonly tracking: CallTracking = new Map();
  private readonly seen = new Map<string, Set<string>>();
  private readonly storedOutside = new Map<string, Set<string>>();

  constructor(
    private readonly home: string,
    private readonly previousHome: string | undefined,
  ) {}

  session(sessionID: string, parentID?: string): void {
    this.sessions.set(sessionID, { rows: [], ...(parentID === undefined ? {} : { parentID }) });
  }

  user(sessionID: string, text: string): string {
    return this.push(sessionID, { id: rowId(), type: 'user', text, time: { created: this.tick() } });
  }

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

  history(sessionID: string): SessionRow[] {
    const rows = this.rows(sessionID);
    const start = rows.findLastIndex(row => row.type === 'compaction' && row.status === 'completed');
    if (start === -1) return rows.map(strip);
    const compaction = rows[start]!;
    const keepID = compaction.metadata?.keepID;
    const from = rows.findIndex(row => row.id === keepID);
    const recent = from === -1 ? '' : rows.slice(from, start).map(recentText).filter(Boolean).join('\n\n');
    return [
      { ...strip(compaction), metadata: { ...compaction.metadata, recent } } as SessionRow,
      ...rows.slice(start + 1).map(strip),
    ];
  }

  async context(sessionID: string): Promise<SessionContext> {
    const event = this.request(sessionID) as SessionContext;
    const view = [...event.messages];
    const state = this.runtime.session(sessionID);
    const before: CallState = { restarted: state.lastUserId === undefined, floor: state.floorRetained?.ids ?? [] };
    for (const hook of this.hooks.get('context') ?? []) await hook(event as never);
    await this.check(sessionID, view, event, before);
    return event;
  }

  async attach(sessionID: string): Promise<{ progress: Array<[number, number]>; outcome: Error | undefined }> {
    const progress: Array<[number, number]> = [];
    const outcome = await this.outside(sessionID, () =>
      this.runtime
        .attach(sessionID, (done, total) => progress.push([done, total]))
        .then(
          () => undefined,
          (error: unknown) => error as Error,
        ),
    );
    return { progress, outcome };
  }

  // Records the units `write` stored that no hook view held, as `storedOutside`.
  private async outside<T>(sessionID: string, write: () => Promise<T>): Promise<T> {
    const before = new Set((await this.units(sessionID)).map(unit => unit.id));
    const result = await write();
    const seen = this.seen.get(sessionID) ?? new Set<string>();
    const outside = this.storedOutside.get(sessionID) ?? new Set<string>();
    for (const unit of await this.units(sessionID)) {
      if (!before.has(unit.id) && !seen.has(unit.id)) outside.add(unit.id);
    }
    this.storedOutside.set(sessionID, outside);
    return result;
  }

  /**
   * As in OpenCode, the row is written `running` before the hook runs and completed after it.
   * `cut` shows the history up to that row and writes nothing, as a background precompute.
   */
  async compact(sessionID: string, { cut }: { cut?: string } = {}): Promise<SessionCompaction> {
    const fallback = this.history(sessionID).findLast(row => row.type === 'user')?.id;
    const event = this.request(sessionID) as SessionCompaction;
    if (cut !== undefined) {
      const at = idsOf(event.messages).indexOf(cut);
      event.messages = event.messages.slice(0, at);
    }
    const id = rowId();
    const written = cut === undefined;
    if (written)
      this.push(sessionID, {
        id,
        type: 'compaction',
        status: 'running',
        reason: 'auto',
        time: { created: this.tick() },
      });
    for (const hook of this.hooks.get('compaction') ?? []) await hook(event as never);
    if (!written) return event;
    const session = this.sessions.get(sessionID)!;
    const at = session.rows.findIndex(row => row.id === id);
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

  async idle(sessionID: string): Promise<void> {
    const event = { sessionID, background: [] } as unknown as SessionIdle;
    await this.outside(sessionID, async () => {
      for (const hook of this.hooks.get('experimental.idle') ?? []) await hook(event as never);
    });
  }

  async stageRevert(sessionID: string, messageID: string): Promise<void> {
    await this.handlers.get('session.revert.staged')?.({ data: { sessionID, revert: { messageID } } } as {
      data: { sessionID: string };
    });
  }

  /** `between` runs after the rows are deleted and before the handler, as a prompt admitted then. */
  async commitRevert(
    sessionID: string,
    to: string,
    { between }: { between?: () => Promise<void> } = {},
  ): Promise<void> {
    const session = this.sessions.get(sessionID)!;
    const at = session.rows.findIndex(row => row.id === to);
    session.rows = session.rows.slice(0, at);
    await between?.();
    await commitRevert(this.runtime, this.ctx, sessionID, to);
  }

  async fork(parentID: string, options: { before?: string; notice?: boolean } = {}): Promise<string> {
    const parent = this.sessions.get(parentID)!;
    const sessionID = `ses_fork_${this.seq}`;
    const boundaryID = options.before ?? parent.rows.at(-1)!.id;
    const at = parent.rows.findIndex(row => row.id === boundaryID);
    const copied = parent.rows.slice(0, options.before === undefined ? at + 1 : at);
    const prefix = rowId();
    const map = new Map(copied.map(row => [row.id, `${prefix}_${row.seq}`]));
    const rows = copied.map(row => {
      const copy = { ...structuredClone(row), id: map.get(row.id)! } as Row;
      const keepID = copy.metadata?.keepID;
      if (typeof keepID === 'string' && map.has(keepID)) copy.metadata = { ...copy.metadata, keepID: map.get(keepID)! };
      return copy;
    });
    this.sessions.set(sessionID, {
      rows,
      fork: {
        sessionID: parentID,
        boundary: { type: options.before === undefined ? 'through' : 'before', messageID: boundaryID },
      },
    });
    if (options.notice) {
      this.push(sessionID, {
        id: `msg_fork_notice_${sessionID}`,
        type: 'synthetic',
        text: 'Fork notice',
        time: { created: this.tick() },
      });
    }
    await this.outside(sessionID, async () => {
      for (const hook of this.hooks.get('fork') ?? []) await hook({ sessionID } as never);
    });
    return sessionID;
  }

  async units(sessionID: string): Promise<MastraDBMessage[]> {
    const { messages } = await this.runtime
      .engine(sessionID)
      .getStorage()
      .listMessages({ threadId: sessionID, perPage: false, orderBy: { field: 'createdAt', direction: 'ASC' } });
    return messages;
  }

  async record(sessionID: string) {
    return this.runtime.engine(sessionID).getRecord(sessionID, resourceIdOf(sessionID));
  }

  async close(): Promise<void> {
    await this.runtime.dispose();
    delete globals[key];
    if (this.previousHome === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = this.previousHome;
    try {
      rmSync(this.home, { recursive: true, force: true });
    } catch (error) {
      // Windows can hold the closed database file for a moment.
      const code = (error as { code?: string }).code;
      if (code !== 'EBUSY' && code !== 'EPERM') throw error;
    }
  }

  rows(sessionID: string): Row[] {
    return this.sessions.get(sessionID)!.rows;
  }

  private async check(
    sessionID: string,
    view: SessionRequestMessage[],
    event: SessionContext,
    before: CallState,
  ): Promise<void> {
    const state = this.runtime.session(sessionID);
    const units = toUnits(view).units;
    const ids = units.map(unit => unit.hostId);
    const { unread, firstSeen } = trackCall(this.tracking, {
      sessionID,
      units: viewUnits(view),
      step: state.step,
      restarted: before.restarted,
      storedOutside: this.storedOutside.get(sessionID),
    });
    const seen = this.seen.get(sessionID) ?? new Set<string>();
    for (const id of ids) seen.add(id);
    this.seen.set(sessionID, seen);
    for (const id of ids) this.storedOutside.get(sessionID)?.delete(id);
    // Views are tracked before the session is managed, so attach knows what earlier calls sent.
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
        view: new Set(units.map(unit => unit.hostId)),
        checkpointSent: toUnits(event.messages).units.some(unit => unit.origin === 'checkpoint'),
        unread,
        floor: new Set([...(state.step > 0 ? before.floor : []), ...(state.floorRetained?.ids ?? [])]),
        firstSeen,
      }),
      ...checkpointProblems({ rows, record, view: units, sent: event.messages }),
    ];
    for (const problem of problems) this.violations.push(`${sessionID}: ${problem}`);
  }

  private request(sessionID: string): SessionContext {
    return {
      sessionID,
      agent: 'build',
      model: { ...MODEL },
      system: [{ type: 'text', text: 'OpenCode system prompt' }],
      messages: rowsToHookMessages(this.history(sessionID)),
      options: {},
      tools: {},
    } as unknown as SessionContext;
  }

  private push(sessionID: string, row: Record<string, unknown>): string {
    this.seq += 1;
    this.sessions.get(sessionID)!.rows.push({ ...row, seq: this.seq } as unknown as Row);
    return row.id as string;
  }

  // The wall clock, as OpenCode stamps rows and the mirror stamps units.
  private tick(): number {
    return Date.now();
  }
}

interface CallState {
  restarted: boolean;
  floor: readonly string[];
}

function head(text: string): string {
  return text.slice(0, 60);
}

/**
 * The rule the coverage helper cannot see: each unit a sent plugin checkpoint stands in for is in
 * its text or observed, and its carried request is sent while no newer user unit is in view.
 */
function checkpointProblems(input: {
  rows: MastraDBMessage[];
  record: Parameters<typeof coveredByRecord>[1];
  view: UnitDraft[];
  sent: SessionRequestMessage[];
}): string[] {
  const { rows, record, view, sent } = input;
  const problems: string[] = [];
  const inView = new Set(view.map(unit => unit.hostId));
  const sentText = sent.map(message => textOf(message)).join('\n');
  for (const message of sent) {
    const own = (message as { metadata?: Record<string, { cursor?: unknown; request?: unknown }> }).metadata?.[
      'mastra-om'
    ];
    if (typeof own?.cursor !== 'number') continue;
    const id = (message as { id?: string }).id;
    const text = textOf(message);
    const stored = rows.find(row => row.id === id);
    const at = stored === undefined ? Number.POSITIVE_INFINITY : new Date(stored.createdAt).getTime();
    for (const row of rows) {
      if (row.id === id || inView.has(row.id) || new Date(row.createdAt).getTime() >= at) continue;
      if (
        typeof (row.content.metadata as Record<string, { cursor?: unknown }> | undefined)?.['mastra-om']?.cursor ===
        'number'
      )
        continue;
      if (coveredByRecord(row, record, rows)) continue;
      const first = row.content.parts.find(part => part.type === 'text') as { text: string } | undefined;
      if (first === undefined || !text.includes(head(first.text))) {
        problems.push(`unit ${row.id} behind checkpoint ${id} is neither in its text nor observed`);
      }
    }
    const opener = view.findIndex(unit => unit.hostId === id);
    const open = !view.slice(opener + 1).some(unit => unit.origin === 'user');
    if (typeof own.request === 'string' && open && !sentText.includes(head(own.request))) {
      problems.push(`checkpoint ${id} carries a request the model does not receive`);
    }
  }
  return problems;
}

function strip(row: Row): SessionRow {
  const { seq: _, ...rest } = row;
  return rest as unknown as SessionRow;
}

// packages/core/src/session/recent-text.ts
function recentText(row: Row): string {
  if (row.type === 'user') return `[User]: ${row.text}`;
  if (row.type !== 'assistant') return '';
  return row.content
    .flatMap(part => {
      if (part.type === 'text') return [`[Assistant]: ${part.text}`];
      if (part.type !== 'tool' || part.state.status !== 'completed') return [];
      const output = part.state.content.map(item => (item.type === 'text' ? item.text : '')).join('\n');
      return [
        `[Assistant tool call]: ${part.name}(${JSON.stringify(part.state.input)})`,
        `[Tool result]: ${output.length > TOOL_OUTPUT_MAX_CHARS ? `${output.slice(0, TOOL_OUTPUT_MAX_CHARS)}\n[truncated]` : output}`,
      ];
    })
    .join('\n');
}

export async function startHost(options: HostOptions = {}): Promise<Host> {
  const home = mkdtempSync(path.join(tmpdir(), 'mastra-om-history-'));
  const previousHome = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = home;
  delete globals[key];
  const host = new Host(home, previousHome);
  const roleModel = scriptedRoleModel(
    host.calls,
    { ...DEFAULT_REPLIES, ...(options.observer === undefined ? {} : { observer: options.observer }) },
    (role, call) => (role === 'observer' ? options.onObserve?.(call) : undefined),
  );

  host.runtime = getRuntime({
    roleModel,
    statusStore: () => createStatusStore({ flushMs: 0 }),
    mirror: createMirror,
    attach: attachBacklog,
  });

  host.ctx = {
    location: { directory: home },
    event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
    storage: fakeStorage(host.storage),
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

  host.project = createProject(
    host.ctx,
    parseOptions({
      enabled: options.enabled ?? true,
      observation: { messageTokens: options.messageTokens ?? 5_000 },
      reflection: { observationTokens: 40_000 },
    }),
  );
  host.runtime.connect(host.project);
  await host.runtime.ready();
  host.handlers = captureEvents(host.runtime);
  for (const register of [registerTurn, registerSessionEnd, registerCompaction, registerLifecycle]) {
    await register(host.project, host.runtime);
  }
  return host;
}

import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Plugin } from '@opencode/plugin';
import type { SessionGenerate } from '@opencode/plugin/promise/session';
import { parseOptions } from '../../config.js';
import type { HostModelInfo, HostModelRef } from '../../server/agents.js';
import { createMirror } from '../../server/mirror.js';
import { roleModel } from '../../server/model.js';
import type { HostTokens } from '../../server/model.js';
import { createProject } from '../../server/project.js';
import type { Project } from '../../server/project.js';
import { getRuntime } from '../../server/runtime.js';
import type { ProcessRuntime, RuntimeFactories } from '../../server/runtime.js';
import { createStatusStore } from '../../server/status.js';

// A stand-in for the OpenCode calls of the model path. It does not model OpenCode's retries or
// request building; e2e/contract/model.test.ts runs the same path against a real host.

type GenerateReply = { text: string; tokens?: Partial<HostTokens> } | Error;

export interface GenerateRecord {
  sessionID: string;
  /** The request after every hook ran. */
  event: SessionGenerate;
}

export interface FakeSession {
  id: string;
  parentID?: string;
  agent?: string;
  model?: HostModelRef;
  title?: string;
}

export interface FakeHostOptions {
  models?: Array<Partial<HostModelInfo> & Pick<HostModelInfo, 'providerID' | 'id'>>;
  agents?: Record<string, { model?: HostModelRef }>;
  sessions?: FakeSession[];
  defaultModel?: Partial<HostModelInfo> & Pick<HostModelInfo, 'providerID' | 'id'>;
  reply?: (record: GenerateRecord, signal: AbortSignal | undefined) => GenerateReply | Promise<GenerateReply>;
}

export interface FakeHost {
  ctx: Plugin.Context;
  sessions: Map<string, FakeSession>;
  storage: Map<string, unknown>;
  generates: GenerateRecord[];
  /** Agents as the plugin's `agent.transform` left them. */
  agents: Map<string, Record<string, unknown>>;
  emit(event: { type: 'session.deleted'; data: { sessionID: string } }): void;
}

function model(info: Partial<HostModelInfo> & Pick<HostModelInfo, 'providerID' | 'id'>): HostModelInfo {
  return {
    modelID: info.id,
    name: info.id,
    status: 'active',
    enabled: true,
    capabilities: { tools: true, input: ['text'], output: ['text'] },
    variants: [],
    cost: [],
    limit: { context: 200_000, output: 32_000 },
    time: { released: 0 },
    ...info,
  } as HostModelInfo;
}

/** Shaped like OpenCode's `AIError` (packages/ai/src/schema/errors.ts). */
export function hostError(input: { tag: 'RateLimit' | 'Authentication'; message: string; status: number }): Error {
  const reason = { _tag: input.tag, message: input.message, http: { status: input.status, headers: {} } };
  return Object.assign(new Error(input.message, { cause: reason }), {
    name: 'AIError',
    _tag: 'AI.Error',
    reason,
    status: input.status,
    isRetryable: input.tag !== 'Authentication',
  });
}

export function fakeHost(options: FakeHostOptions = {}): FakeHost {
  const models = (options.models ?? []).map(model);
  const sessions = new Map((options.sessions ?? []).map(session => [session.id, { ...session }]));
  const storage = new Map<string, unknown>();
  const hooks: Array<(event: SessionGenerate) => void | Promise<void>> = [];
  const listeners = new Set<(event: unknown) => void>();
  let next = 0;
  let eventID = 0;

  const notFound = (id: string) => Object.assign(new Error(`Session not found: ${id}`), { status: 404 });

  const host: FakeHost = {
    ctx: undefined as unknown as Plugin.Context,
    sessions,
    storage,
    generates: [],
    agents: new Map(),
    emit(event) {
      for (const listener of listeners) listener({ id: `evt_${++eventID}`, ...event });
    },
  };

  const ctx = {
    location: { directory: path.join(tmpdir(), 'mastra-om-fake-location') },
    event: {
      subscribe: ({ signal }: { signal?: AbortSignal } = {}) => ({
        async *[Symbol.asyncIterator]() {
          const pending: unknown[] = [];
          let wake: (() => void) | undefined;
          const push = (event: unknown) => {
            pending.push(event);
            wake?.();
          };
          listeners.add(push);
          signal?.addEventListener('abort', () => wake?.());
          try {
            while (!signal?.aborted) {
              const event = pending.shift();
              if (event !== undefined) yield event;
              else await new Promise<void>(resolve => (wake = resolve));
            }
          } finally {
            listeners.delete(push);
          }
        },
      }),
    },
    model: {
      list: async () => ({ data: models }),
      default: async () => ({ data: options.defaultModel === undefined ? null : model(options.defaultModel) }),
    },
    agent: {
      get: async ({ agentID }: { agentID: string }) => {
        const agent = options.agents?.[agentID];
        if (agent === undefined) throw new Error(`Agent not found: ${agentID}`);
        return { data: { id: agentID, ...agent } };
      },
      transform: async (callback: (editor: unknown) => void) => {
        callback({
          update: (id: string, edit: (agent: Record<string, unknown>) => void) => {
            const agent = host.agents.get(id) ?? { name: id, mode: 'subagent', hidden: false, permissions: [] };
            edit(agent);
            host.agents.set(id, agent);
          },
        });
        return { dispose: async () => {} };
      },
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const session = sessions.get(sessionID);
        if (session === undefined) throw notFound(sessionID);
        return session;
      },
      create: async (input: Omit<FakeSession, 'id'>) => {
        const session = { id: `ses_helper_${++next}`, ...input };
        sessions.set(session.id, session);
        return session;
      },
      hook: async (name: string, callback: (event: SessionGenerate) => void | Promise<void>) => {
        if (name === 'generate') hooks.push(callback);
        return { dispose: async () => void hooks.splice(hooks.indexOf(callback), 1) };
      },
      generate: async (input: { sessionID: string; prompt: string }, request?: { signal?: AbortSignal }) => {
        const signal = request?.signal;
        if (signal?.aborted) throw signal.reason;
        const session = sessions.get(input.sessionID);
        if (session === undefined) throw notFound(input.sessionID);
        // The shape OpenCode builds for a session with history (packages/core/src/session/generate.ts).
        const event = {
          sessionID: input.sessionID,
          agent: session.agent ?? 'build',
          model: session.model ?? { providerID: 'none', id: 'none' },
          system: [{ type: 'text', text: 'OpenCode environment and instructions' }],
          messages: [{ role: 'user', content: [{ type: 'text', text: input.prompt }] }],
          options: {},
          tools: { read: { description: 'Read a file', input: { type: 'object' } } },
        } as unknown as SessionGenerate;
        for (const hook of hooks) await hook(event);
        const record = { sessionID: input.sessionID, event };
        host.generates.push(record);
        const reply: GenerateReply = await (options.reply ?? (() => ({ text: 'ok' })))(record, signal);
        if (reply instanceof Error) throw reply;
        return {
          text: reply.text,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 }, ...reply.tokens },
          cost: 0,
        };
      },
    },
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => void storage.set(key, value),
      remove: async (key: string) => void storage.delete(key),
      scan: async ({ prefix }: { prefix: string }) => ({
        entries: [...storage.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, value]) => ({ key, value })),
      }),
    },
  };
  host.ctx = ctx as unknown as Plugin.Context;
  return host;
}

const RUNTIME_KEY = Symbol.for('mastra-om');
const DATA_HOME_PREFIX = 'mastra-om-model-';
const STALE_MS = 10 * 60_000;

// On Windows the LibSQL file stays locked until its worker exits, so EBUSY and EPERM leave the
// directory for a later run.
function removeDirectory(directory: string): void {
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EBUSY' && code !== 'EPERM') throw error;
  }
}

function removeStaleDataHomes(): void {
  const root = tmpdir();
  for (const name of readdirSync(root)) {
    if (!name.startsWith(DATA_HOME_PREFIX)) continue;
    const directory = path.join(root, name);
    // Another run may remove or still hold the directory; the sweep ignores every error.
    try {
      if (Date.now() - statSync(directory).mtimeMs < STALE_MS) continue;
      removeDirectory(directory);
    } catch {
      continue;
    }
  }
}

removeStaleDataHomes();

/** The plugin's real runtime with `ctx` as its only location, on a database in a temporary data home. */
export async function startRuntime(
  ctx: Plugin.Context,
): Promise<{ runtime: ProcessRuntime; project: Project; close(): Promise<void> }> {
  const previous = process.env.XDG_DATA_HOME;
  const home = mkdtempSync(path.join(tmpdir(), DATA_HOME_PREFIX));
  process.env.XDG_DATA_HOME = home;
  delete (globalThis as Record<symbol, unknown>)[RUNTIME_KEY];
  const factories: RuntimeFactories = {
    roleModel,
    statusStore: enabled => createStatusStore({ enabled }),
    mirror: createMirror,
    attach: async () => {
      throw new Error('unavailable');
    },
  };
  const runtime = getRuntime(factories);
  const project = createProject(ctx, parseOptions(undefined));
  const connection = runtime.connect(project);
  await runtime.ready();
  return {
    runtime,
    project,
    async close() {
      await connection.disconnect();
      delete (globalThis as Record<symbol, unknown>)[RUNTIME_KEY];
      if (previous === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previous;
      removeDirectory(home);
    },
  };
}

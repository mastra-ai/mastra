import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Plugin } from '@opencode/plugin';
import { parseOptions } from '../../src/config.js';
import type { HostModelInfo, HostModelRef, HostTokens } from '../../src/host/model-path.js';
import type { GenerateEvent } from '../../src/host/session-hooks.js';
import type { RuntimeFactories } from '../../src/server/contracts.js';
import { createMirror } from '../../src/server/mirror.js';
import { roleModel } from '../../src/server/model.js';
import { getRuntime } from '../../src/server/runtime.js';
import type { ProcessRuntime } from '../../src/server/runtime.js';
import { createStatusStore } from '../../src/server/status.js';

// A stand-in for the parts of OpenCode the model path calls: models, agents, sessions with
// `generate`, the `generate` hook, the event stream and plugin storage. It does not model
// OpenCode's own retries, its request building or its provider errors beyond their shape; the
// contract test in test/contract/model.test.ts runs the same path against a real host. The
// plugin's runtime is the real one, on a database in a temporary data home.

/** What a scripted `generate` returns, or throws. */
export type GenerateReply = { text: string; tokens?: Partial<HostTokens> } | Error;

/** One `generate` call as the host saw it, after every hook ran. */
export interface GenerateRecord {
  sessionID: string;
  prompt: string;
  event: GenerateEvent;
}

/** A session the fake host knows. */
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
  /** Called for each `generate` after the hooks; may wait on `signal`. */
  reply?: (record: GenerateRecord, signal: AbortSignal | undefined) => GenerateReply | Promise<GenerateReply>;
}

/** A fake host plus the records tests assert on. */
export interface FakeHost {
  ctx: Plugin.Context;
  sessions: Map<string, FakeSession>;
  storage: Map<string, unknown>;
  generates: GenerateRecord[];
  created: FakeSession[];
  removed: string[];
  switched: Array<{ sessionID: string; model: HostModelRef }>;
  /** Whether `generate` runs the registered hooks, as OpenCode does; off simulates a lost rewrite. */
  runHooks: boolean;
  /** Publishes an event on the host's stream, as OpenCode does for every location. */
  emit(event: { type: 'session.deleted'; data: { sessionID: string } }): void;
}

/** A model entry with the fields resolution reads. */
export function model(info: Partial<HostModelInfo> & Pick<HostModelInfo, 'providerID' | 'id'>): HostModelInfo {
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

/**
 * An error shaped like OpenCode's `AIError` (packages/ai/src/schema/errors.ts:261-290, 363): the
 * reason under `cause`, `status` from the reason's HTTP response, and `isRetryable` as a getter.
 */
export function hostError(input: {
  tag: 'RateLimit' | 'ProviderInternal' | 'Transport' | 'Authentication';
  message: string;
  status?: number;
  code?: string;
}): Error {
  const reason = {
    _tag: input.tag,
    message: input.message,
    ...(input.status === undefined ? {} : { http: { status: input.status, headers: {} } }),
    ...(input.code === undefined ? {} : { code: input.code }),
  };
  /** Mirrors `AIError`: a tagged error whose details live on its reason. */
  class AIError extends Error {
    readonly _tag = 'AI.Error';
    override readonly name = 'AIError';
    readonly reason = reason;

    /** Builds the error with the reason as its cause, as `AIError` does. */
    constructor() {
      super(reason.message, { cause: reason });
    }

    /** HTTP status of the failed response, when there was one. */
    get status(): number | undefined {
      return reason.http?.status;
    }

    /** OpenCode's verdict: rate limits, provider errors and transport failures may succeed again. */
    get isRetryable(): boolean {
      return reason._tag !== 'Authentication';
    }
  }
  return new AIError();
}

/** Builds the fake host. */
export function fakeHost(options: FakeHostOptions = {}): FakeHost {
  const models = (options.models ?? []).map(model);
  const sessions = new Map((options.sessions ?? []).map(session => [session.id, { ...session }]));
  const storage = new Map<string, unknown>();
  const hooks: Array<(event: GenerateEvent) => void | Promise<void>> = [];
  const listeners = new Set<(event: unknown) => void>();
  let next = 0;
  let eventID = 0;

  /** The error OpenCode gives for a missing session. */
  const notFound = (id: string) => Object.assign(new Error(`Session not found: ${id}`), { status: 404 });

  const host: FakeHost = {
    ctx: undefined as unknown as Plugin.Context,
    sessions,
    storage,
    generates: [],
    created: [],
    removed: [],
    switched: [],
    runHooks: true,
    /** Delivers the event to every open subscription. */
    emit(event) {
      for (const listener of listeners) listener({ id: `evt_${++eventID}`, ...event });
    },
  };

  const ctx = {
    location: { directory: path.join(tmpdir(), 'mastra-om-fake-location') },
    event: {
      /** A stream of emitted events until `signal` aborts. */
      subscribe: ({ signal }: { signal?: AbortSignal } = {}) => ({
        /** Yields emitted events in order. */
        async *[Symbol.asyncIterator]() {
          const pending: unknown[] = [];
          let wake: (() => void) | undefined;
          /** Queues one event and wakes the reader. */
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
      /** The configured catalogue. */
      list: async () => ({ data: models }),
      /** The configured server default, or null. */
      default: async () => ({ data: options.defaultModel === undefined ? null : model(options.defaultModel) }),
    },
    agent: {
      /** The agent's configured model; unknown agents reject as in OpenCode. */
      get: async ({ agentID }: { agentID: string }) => {
        const agent = options.agents?.[agentID];
        if (agent === undefined) throw new Error(`Agent not found: ${agentID}`);
        return { data: { id: agentID, ...agent } };
      },
      /** Accepts and ignores the transform; the shape is covered by the contract test. */
      transform: async () => ({ dispose: async () => {} }),
    },
    session: {
      /** The session, or a rejection for a missing one. */
      get: async ({ sessionID }: { sessionID: string }) => {
        const session = sessions.get(sessionID);
        if (session === undefined) throw notFound(sessionID);
        return session;
      },
      /** Creates a session with the given fields. */
      create: async (input: Omit<FakeSession, 'id'>) => {
        const session = { id: `ses_helper_${++next}`, ...input };
        sessions.set(session.id, session);
        host.created.push(session);
        return session;
      },
      /** Removes a session. */
      remove: async ({ sessionID }: { sessionID: string }) => {
        host.removed.push(sessionID);
        sessions.delete(sessionID);
      },
      /** Sets a session's model. */
      switchModel: async (input: { sessionID: string; model: HostModelRef }) => {
        host.switched.push(input);
        const session = sessions.get(input.sessionID);
        if (session !== undefined) session.model = input.model;
      },
      /** Registers a `generate` hook. */
      hook: async (name: string, callback: (event: GenerateEvent) => void | Promise<void>) => {
        if (name === 'generate') hooks.push(callback);
        return {
          /** Unregisters it. */
          dispose: async () => void hooks.splice(hooks.indexOf(callback), 1),
        };
      },
      /** Runs the hooks over the request OpenCode would build, then the scripted reply. */
      generate: async (input: { sessionID: string; prompt: string }, request?: { signal?: AbortSignal }) => {
        const signal = request?.signal;
        if (signal?.aborted) throw signal.reason;
        const session = sessions.get(input.sessionID);
        if (session === undefined) throw notFound(input.sessionID);
        // The shape OpenCode builds for a session with history (packages/core/src/session/generate.ts:86-119).
        const event = {
          sessionID: input.sessionID,
          agent: session.agent ?? 'build',
          model: session.model ?? { providerID: 'none', id: 'none' },
          system: [{ type: 'text', text: 'OpenCode environment and instructions' }],
          messages: [{ role: 'user', content: [{ type: 'text', text: input.prompt }] }],
          options: {},
          tools: { read: { description: 'Read a file', input: { type: 'object' } } },
        } as unknown as GenerateEvent;
        if (host.runHooks) for (const hook of hooks) await hook(event);
        const record = { sessionID: input.sessionID, prompt: input.prompt, event };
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
      /** Reads a key. */
      get: async (key: string) => storage.get(key),
      /** Writes a key. */
      set: async (key: string, value: unknown) => void storage.set(key, value),
      /** Removes a key. */
      remove: async (key: string) => void storage.delete(key),
      /** Lists keys under a prefix, in one page. */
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
/** Prefix of the temporary data homes {@link startRuntime} creates. */
const DATA_HOME_PREFIX = 'mastra-om-model-';
/** Age after which a leftover data home belongs to no running test. */
const STALE_MS = 10 * 60_000;

/**
 * Removes `directory`. On Windows the LibSQL file stays locked until the worker that opened it
 * exits, so `EBUSY` and `EPERM` leave it for a later run; anything else is a real failure.
 */
function removeDirectory(directory: string): void {
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EBUSY' && code !== 'EPERM') throw error;
  }
}

/** Removes data homes older than {@link STALE_MS} that earlier runs could not delete. */
function removeStaleDataHomes(): void {
  const root = tmpdir();
  for (const name of readdirSync(root)) {
    if (!name.startsWith(DATA_HOME_PREFIX)) continue;
    const directory = path.join(root, name);
    try {
      if (Date.now() - statSync(directory).mtimeMs < STALE_MS) continue;
    } catch {
      // Removed meanwhile by another worker.
      continue;
    }
    removeDirectory(directory);
  }
}

// Runs once per test file, when the file loads this fixture.
removeStaleDataHomes();

/**
 * The plugin's real runtime with `ctx` as its only location, on a database in a fresh temporary
 * data home. `close` disconnects the location, which disposes the runtime, then deletes the data
 * home.
 */
export async function startRuntime(ctx: Plugin.Context): Promise<{ runtime: ProcessRuntime; close(): Promise<void> }> {
  const previous = process.env.XDG_DATA_HOME;
  const home = mkdtempSync(path.join(tmpdir(), DATA_HOME_PREFIX));
  process.env.XDG_DATA_HOME = home;
  delete (globalThis as Record<symbol, unknown>)[RUNTIME_KEY];
  const factories: RuntimeFactories = {
    roleModel,
    statusStore: createStatusStore,
    mirror: createMirror,
    /** Backlog attach is not part of the model path. */
    attach: async () => {
      throw new Error('unavailable');
    },
  };
  const runtime = getRuntime(parseOptions(undefined), factories);
  const connection = runtime.connect(ctx);
  await runtime.ready();
  return {
    runtime,
    /** Disposes the runtime, restores the data home setting and deletes the temporary one. */
    async close() {
      await connection.disconnect();
      delete (globalThis as Record<symbol, unknown>)[RUNTIME_KEY];
      if (previous === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previous;
      removeDirectory(home);
    },
  };
}

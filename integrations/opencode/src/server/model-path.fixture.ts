import type { Plugin } from '@opencode/plugin';
import type { HostModelInfo, HostModelRef, HostTokens } from '../host/model-path.js';
import type { GenerateEvent } from '../host/session-hooks.js';
import type { Runtime } from './contracts.js';
import { createStatusStore } from './status.js';

// A stand-in for the parts of OpenCode the model path calls: models, agents, sessions with
// `generate`, the `generate` hook and plugin storage. Test support only; the contract test in
// test/contract/model.test.ts runs the same path against a real host.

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
  defaultModel?: HostModelRef;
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
  switched: Array<{ sessionID: string; model: HostModelRef }>;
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

/** Builds the fake host. */
export function fakeHost(options: FakeHostOptions = {}): FakeHost {
  const models = (options.models ?? []).map(model);
  const sessions = new Map((options.sessions ?? []).map(session => [session.id, { ...session }]));
  const storage = new Map<string, unknown>();
  const hooks: Array<(event: GenerateEvent) => void | Promise<void>> = [];
  const generates: GenerateRecord[] = [];
  const created: FakeSession[] = [];
  const switched: FakeHost['switched'] = [];
  let next = 0;

  const notFound = (id: string) => Object.assign(new Error(`Session not found: ${id}`), { status: 404 });

  const ctx = {
    model: {
      list: async () => ({ data: models }),
      default: async () => ({
        data: options.defaultModel === undefined ? null : model(options.defaultModel),
      }),
    },
    agent: {
      get: async ({ agentID }: { agentID: string }) => {
        const agent = options.agents?.[agentID];
        if (agent === undefined) throw new Error(`Agent not found: ${agentID}`);
        return { data: { id: agentID, ...agent } };
      },
      transform: async () => ({ dispose: async () => {} }),
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const session = sessions.get(sessionID);
        if (session === undefined) throw notFound(sessionID);
        return session;
      },
      create: async (input: { parentID: string; agent: string; model: HostModelRef; title: string }) => {
        const session = { id: `ses_helper_${++next}`, ...input };
        sessions.set(session.id, session);
        created.push(session);
        return session;
      },
      switchModel: async (input: { sessionID: string; model: HostModelRef }) => {
        switched.push(input);
        const session = sessions.get(input.sessionID);
        if (session !== undefined) session.model = input.model;
      },
      hook: async (name: string, callback: (event: GenerateEvent) => void | Promise<void>) => {
        if (name === 'generate') hooks.push(callback);
        return { dispose: async () => void hooks.splice(hooks.indexOf(callback), 1) };
      },
      generate: async (input: { sessionID: string; prompt: string }, request?: { signal?: AbortSignal }) => {
        const signal = request?.signal;
        if (signal?.aborted) throw signal.reason;
        const session = sessions.get(input.sessionID);
        if (session === undefined) throw notFound(input.sessionID);
        // The shape OpenCode builds for a session with no history (packages/core/src/session/generate.ts).
        const event = {
          sessionID: input.sessionID,
          agent: session.agent ?? 'build',
          model: session.model ?? { providerID: 'none', id: 'none' },
          system: [{ type: 'text', text: 'OpenCode environment and instructions' }],
          messages: [{ role: 'user', content: [{ type: 'text', text: input.prompt }] }],
          options: {},
          tools: { read: { description: 'Read a file', input: { type: 'object' } } },
        } as unknown as GenerateEvent;
        for (const hook of hooks) await hook(event);
        const record = { sessionID: input.sessionID, prompt: input.prompt, event };
        generates.push(record);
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
  return { ctx: ctx as unknown as Plugin.Context, sessions, storage, generates, created, switched };
}

/**
 * A runtime with the members the model path uses: shared state, a real status store, event
 * registration and `ctxFor`. Deleted-session handlers are collected so a test can fire them.
 */
export function fakeRuntime(ctx: Plugin.Context | undefined): Runtime & {
  deleted(sessionID: string): Promise<void>;
} {
  const shared = new Map<string, unknown>();
  const deletedHandlers = new Map<string, (event: { data: { sessionID: string } }) => unknown>();
  const runtime = {
    status: createStatusStore(),
    shared<T>(key: string, init: () => T): T {
      if (!shared.has(key)) shared.set(key, init());
      return shared.get(key) as T;
    },
    events: {
      on(type: string, key: string, handler: (event: { data: { sessionID: string } }) => unknown) {
        if (type === 'session.deleted') deletedHandlers.set(key, handler);
        return () => deletedHandlers.delete(key);
      },
    },
    ctxFor: () => ctx,
    async deleted(sessionID: string) {
      for (const handler of deletedHandlers.values()) await handler({ data: { sessionID } });
    },
  };
  return runtime as unknown as Runtime & { deleted(sessionID: string): Promise<void> };
}

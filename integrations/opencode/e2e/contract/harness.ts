import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { OpenCodeEvent, PluginInfo } from '@opencode/client';
import type { Plugin } from '@opencode/plugin';
import { vi } from 'vitest';

// Starting a host and a scripted session takes longer than a unit test is given.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

// A throwaway home per contract file (each runs in its own fork): the environment is replaced
// before the SDK is imported, so nothing touches the developer's OpenCode state.

export const PACKAGE_DIR = fileURLToPath(new URL('../../', import.meta.url));

/** `build:lib` writes the first three and `build:gui` the bundle; the turbo `build` runs both. */
const BUILT_PARTS = ['dist/index.js', 'dist/tui.js', 'dist/rpc.js', 'dist/gui-experimental.cjs'] as const;

// The native realpath: the host reports resolved paths (8.3 names on Windows, /private/var on macOS).
const root = mkdtempSync(path.join(realpathSync.native(tmpdir()), 'mastra-om-contract-'));

// Upper case, because Windows lists names as stored (`Path`). Model keys must not leak in.
const KEEP = ['PATH', 'SYSTEMROOT', 'WINDIR', 'PATHEXT', 'COMSPEC', 'SHELL'];
for (const key of Object.keys(process.env)) {
  if (!KEEP.includes(key.toUpperCase())) delete process.env[key];
}
Object.assign(process.env, {
  TEMP: root,
  TMP: root,
  TMPDIR: root,
  HOME: root,
  USERPROFILE: root,
  APPDATA: path.join(root, 'appdata'),
  LOCALAPPDATA: path.join(root, 'localappdata'),
  XDG_CONFIG_HOME: path.join(root, 'config'),
  XDG_DATA_HOME: path.join(root, 'data'),
  XDG_STATE_HOME: path.join(root, 'state'),
  XDG_CACHE_HOME: path.join(root, 'cache'),
});
process.on('exit', () => {
  // Windows releases closed files a moment late; `exit` listeners must block, so retry in place.
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      rmSync(root, { recursive: true, force: true });
      return;
    } catch (error) {
      if (process.platform !== 'win32' || Date.now() > deadline) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
});

export const MODEL = { providerID: 'contract', id: 'scripted' } as const;
/** A second provider, for configuring the Observer away from the session's provider. */
export const ALT_MODEL = { providerID: 'alt', id: 'helper' } as const;
export const DEFAULT_TEXT = 'Scripted reply.';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: unknown;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  /** Empty for title and `ctx.session.generate` requests. */
  tools: string[];
  system: string[];
  user: string[];
}

export type Reply =
  | { text: string }
  | { toolCalls: { name: string; input: Record<string, unknown> }[] }
  /** A context-length error, which OpenCode classifies as overflow. */
  | { overflow: true }
  | { status: number; body: unknown };

/** Returns undefined to let the next rule decide. */
type Responder = (request: ChatRequest) => Reply | undefined;

interface ScriptedModel {
  baseURL: string;
  requests: ChatRequest[];
  /** Responders run newest first, before the queue. */
  script(responder: Responder): () => void;
  /** For agent-loop requests (those offering tools), in order. */
  enqueue(...replies: Reply[]): void;
  close(): Promise<void>;
}

export function messageText(message: ChatMessage): string {
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return '';
  return message.content.map((part: { text?: string }) => part.text ?? '').join('');
}

/**
 * An OpenAI-compatible endpoint on loopback. A request gets the first reply from the scripts, the
 * queue when it offers tools, or `DEFAULT_TEXT`.
 */
async function startScriptedModel(): Promise<ScriptedModel> {
  const requests: ChatRequest[] = [];
  const responders: Responder[] = [];
  const queue: Reply[] = [];

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw) as {
      model?: string;
      messages?: ChatMessage[];
      tools?: { function?: { name?: string } }[];
    };
    const messages = body.messages ?? [];
    const chat: ChatRequest = {
      model: body.model ?? '',
      messages,
      tools: (body.tools ?? []).map(tool => tool.function?.name ?? ''),
      system: messages.filter(message => message.role === 'system').map(messageText),
      user: messages.filter(message => message.role === 'user').map(messageText),
    };
    requests.push(chat);
    let reply: Reply | undefined;
    for (const responder of [...responders].reverse()) {
      reply = responder(chat);
      if (reply) break;
    }
    if (!reply && chat.tools.length > 0) reply = queue.shift();
    send(response, reply ?? { text: DEFAULT_TEXT });
  };

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: String(error) } }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    requests,
    script(responder) {
      responders.push(responder);
      return () => {
        const index = responders.indexOf(responder);
        if (index !== -1) responders.splice(index, 1);
      };
    },
    enqueue(...replies) {
      queue.push(...replies);
    },
    close: () =>
      new Promise(resolve => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function send(response: ServerResponse, reply: Reply): void {
  if ('overflow' in reply) {
    response.writeHead(400, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        error: {
          message: "This model's maximum context length is 1000 tokens. Please reduce the length of the messages.",
          type: 'invalid_request_error',
          code: 'context_length_exceeded',
        },
      }),
    );
    return;
  }
  if ('status' in reply) {
    response.writeHead(reply.status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(reply.body));
    return;
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const chunk = (delta: object, finish: string | null = null) =>
    response.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-contract',
        object: 'chat.completion.chunk',
        created: 0,
        model: 'scripted',
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`,
    );
  if ('toolCalls' in reply) {
    chunk({
      role: 'assistant',
      tool_calls: reply.toolCalls.map((call, index) => ({
        index,
        id: `call_${Date.now()}_${index}`,
        type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.input) },
      })),
    });
    chunk({}, 'tool_calls');
  } else {
    chunk({ role: 'assistant', content: reply.text });
    chunk({}, 'stop');
  }
  response.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-contract',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'scripted',
      choices: [],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    })}\n\n`,
  );
  response.end('data: [DONE]\n\n');
}

function modelConfig(baseURL: string, limits: HarnessOptions['limits'] = {}) {
  return {
    model: `${MODEL.providerID}/${MODEL.id}`,
    small_model: `${MODEL.providerID}/${MODEL.id}`,
    providers: {
      [MODEL.providerID]: {
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL, apiKey: 'contract' },
        models: { [MODEL.id]: limits.session ? { limit: limits.session } : {} },
      },
      [ALT_MODEL.providerID]: {
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL, apiKey: 'contract' },
        models: { [ALT_MODEL.id]: limits.alt ? { limit: limits.alt } : {} },
      },
    },
  };
}

type Sdk = Awaited<ReturnType<typeof import('@opencode/sdk').OpenCode.create>>;
type Session = Awaited<ReturnType<Sdk['sessions']['create']>>;
type SessionCreate = NonNullable<Parameters<Sdk['sessions']['create']>[0]>;
export type PluginEntry = { package: string; options?: unknown };

interface HarnessOptions {
  /** Options for the built `@mastra/opencode` plugin. */
  options?: unknown;
  /** Leave the plugin out of the global config; each location's own `opencode.json` loads it. */
  perLocation?: boolean;
  /** Package plugins loaded after this one. */
  packages?: PluginEntry[];
  /** In-process plugins, set up in every location. */
  plugins?: Plugin.Plugin[];
  /** Merged over the generated host config. */
  config?: Record<string, unknown>;
  /** Limits of the session's model and of the alternative provider's model. */
  limits?: Partial<Record<'session' | 'alt', { context: number; output: number }>>;
}

type ExecutionEnd = Extract<
  OpenCodeEvent,
  { type: 'session.execution.succeeded' | 'session.execution.failed' | 'session.execution.interrupted' }
>;

export interface Harness {
  readonly sdk: Sdk;
  readonly model: ScriptedModel;
  readonly events: OpenCodeEvent[];
  location(name: string): { directory: string };
  /** Waits until the location has loaded its plugins: a cold location lists none. */
  plugin(name: string, id: string): Promise<PluginInfo>;
  session(name: string, input?: Omit<SessionCreate, 'location'>): Promise<Session>;
  /** Resolves with the event that ends the execution. */
  prompt(sessionID: string, text: string): Promise<ExecutionEnd>;
  /** Includes events already received. */
  waitFor<Type extends OpenCodeEvent['type']>(
    type: Type,
    matches?: (event: Extract<OpenCodeEvent, { type: Type }>) => boolean,
  ): Promise<Extract<OpenCodeEvent, { type: Type }>>;
  close(): Promise<void>;
}

/**
 * An in-process OpenCode host loading the built plugin from this package, as `opencode.json` would.
 * Needs the full build (`pnpm turbo build --filter=@mastra/opencode...`); contract tests never
 * build. Import this module before anything that loads the SDK: it replaces `process.env`.
 */
export async function startHarness(input: HarnessOptions = {}): Promise<Harness> {
  for (const file of BUILT_PARTS) {
    if (!existsSync(path.join(PACKAGE_DIR, file))) {
      throw new Error(`${file} is missing. Run the full build first: pnpm turbo build --filter=@mastra/opencode...`);
    }
  }
  const model = await startScriptedModel();
  const { OpenCode } = await import('@opencode/sdk');
  const configDir = path.join(root, 'opencode-config');
  mkdirSync(configDir, { recursive: true });
  const plugins: PluginEntry[] = [
    ...(input.perLocation ? [] : [{ package: PACKAGE_DIR, options: input.options }]),
    ...(input.packages ?? []),
  ];
  const content = { ...modelConfig(model.baseURL, input.limits), plugins, ...input.config };
  let sdk: Sdk;
  try {
    sdk = await OpenCode.create({
      database: { path: ':memory:' },
      config: { directory: configDir, project: input.perLocation === true, content: JSON.stringify(content) },
      models: { fetch: false },
      fs: { filewatcher: false, fff: false },
      plugins: input.plugins ?? [],
    });
  } catch (error) {
    // The server would otherwise keep the test process alive.
    await model.close();
    throw error;
  }

  const events: OpenCodeEvent[] = [];
  const abort = new AbortController();
  const reading = (async () => {
    for await (const event of sdk.events.subscribe({ signal: abort.signal })) events.push(event);
  })().catch(() => {});

  const harness: Harness = {
    sdk,
    model,
    events,
    location(name) {
      const directory = path.join(root, 'locations', name);
      mkdirSync(directory, { recursive: true });
      return { directory };
    },
    async plugin(name, id) {
      const location = harness.location(name);
      const list = await until(
        () => sdk.plugin.list({ location }),
        result => result.data.some(plugin => plugin.id === id),
      );
      return list.data.find(plugin => plugin.id === id)!;
    },
    session(name, rest = {}) {
      return sdk.sessions.create({ ...rest, location: harness.location(name) });
    },
    async prompt(sessionID, text) {
      const seen = events.length;
      await sdk.sessions.prompt({ sessionID, text });
      return until(
        () =>
          events
            .slice(seen)
            .find(
              (event): event is ExecutionEnd =>
                (event.type === 'session.execution.succeeded' ||
                  event.type === 'session.execution.failed' ||
                  event.type === 'session.execution.interrupted') &&
                event.data.sessionID === sessionID,
            ),
        found => found !== undefined,
      ) as Promise<ExecutionEnd>;
    },
    waitFor(type, matches = () => true) {
      return until(
        () => events.find(event => event.type === type && matches(event as never)),
        found => found !== undefined,
      ) as never;
    },
    async close() {
      abort.abort();
      try {
        await sdk.close();
        await reading;
      } finally {
        await model.close();
      }
    },
  };
  return harness;
}

export async function until<T>(read: () => T | Promise<T>, accepts: (value: T) => boolean, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (accepts(last)) return last;
    await sleep(25);
  }
  throw new Error(`Condition not reached: ${JSON.stringify(last)?.slice(0, 2000)}`);
}

/** The plugin's process-wide entry on `globalThis`; `runtime` is unset after disposal. */
export function sharedRuntime():
  { runtime?: { registered: ReadonlyMap<string, readonly string[]>; disposed: boolean }; build: string } | undefined {
  return (globalThis as Record<symbol, never>)[Symbol.for('mastra-om')];
}

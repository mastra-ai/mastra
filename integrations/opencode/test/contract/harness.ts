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

// Throwaway home for one contract test file. Vitest runs each contract file in its own process
// (`pool: 'forks'`), so the environment is replaced here, before the SDK is imported, and nothing
// reads or writes the developer's OpenCode config, credentials, database or sessions.

/** The plugin package directory; the host loads the built plugin from it like an installed one. */
export const PACKAGE_DIR = fileURLToPath(new URL('../../', import.meta.url));

/**
 * Built files of every part the package exports: server, TUI, RPC contract and desktop bundle.
 * `build:lib` writes the first three and `build:gui` the bundle; the turbo `build` runs both.
 */
export const BUILT_PARTS = ['dist/index.js', 'dist/tui.js', 'dist/rpc.js', 'dist/gui-experimental.cjs'] as const;

// The native realpath, because the host reports resolved paths: Windows can hand out an 8.3 temp
// path (C:\Users\RUNNER~1\...), and macOS reaches /private/var through /var.
export const root = mkdtempSync(path.join(realpathSync.native(tmpdir()), 'mastra-om-contract-'));

// Upper case, because Windows lists names as stored (`Path`, `ComSpec`).
// MASTRA_OM_RECORD asks the probe tests to rewrite test/fixtures/context.
const KEEP = ['PATH', 'SYSTEMROOT', 'WINDIR', 'PATHEXT', 'COMSPEC', 'SHELL', 'MASTRA_OM_RECORD'];
for (const key of Object.keys(process.env)) {
  // Model keys and personal settings would otherwise leak into the host.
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
  // Windows releases a closed process's files a moment late, and rmSync gives up at once on
  // that access-denied error, so retry for a while. `exit` listeners must block.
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

// ---------------------------------------------------------------------------------------------
// Scripted model

/** The default model of every harness host. */
export const MODEL = { providerID: 'contract', id: 'scripted' } as const;
/** A model of a second provider, for configuring the Observer away from the session's provider. */
export const ALT_MODEL = { providerID: 'alt', id: 'helper' } as const;
/** What the model answers when no script and no queued reply applies. */
export const DEFAULT_TEXT = 'Scripted reply.';

/** A chat completions message as the host sends it. */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: unknown;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

/** One request the scripted model received. */
export interface ChatRequest {
  /** The model id from the request body (`scripted` or `helper`). */
  model: string;
  messages: ChatMessage[];
  /** Names of the tools offered; empty for title and `ctx.session.generate` requests. */
  tools: string[];
  /** Text of every system message, in order. */
  system: string[];
  /** Text of every user message, in order. */
  user: string[];
}

/** What the scripted model sends back for one request. */
export type Reply =
  | { text: string; reasoning?: string; usage?: { input: number; output: number } }
  | { toolCalls: { name: string; input: Record<string, unknown> }[]; reasoning?: string }
  /** A provider context-length error, which OpenCode classifies as overflow. */
  | { overflow: true }
  /** Any other HTTP error. */
  | { status: number; body: unknown };

/**
 * Picks the reply for a request, or returns undefined to let the next rule decide. A responder
 * may return a promise to hold the reply, for tests that need requests to overlap.
 */
export type Responder = (request: ChatRequest) => Reply | undefined | Promise<Reply | undefined>;

/** The scripted OpenAI-compatible endpoint the harness host talks to. */
export interface ScriptedModel {
  /** Base URL of the endpoint, `http://127.0.0.1:<port>/v1`. */
  baseURL: string;
  /** Every request, oldest first. */
  requests: ChatRequest[];
  /**
   * Adds a responder. Responders run newest first, before the queue. Returns its removal.
   */
  script(responder: Responder): () => void;
  /** Queues replies for agent-loop requests (those offering tools), consumed in order. */
  enqueue(...replies: Reply[]): void;
  /** Stops the server and drops open connections. */
  close(): Promise<void>;
}

/** Text of a chat message, whether its content is a string or an array of text parts. */
export function messageText(message: ChatMessage): string {
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return '';
  return message.content.map((part: { text?: string }) => part.text ?? '').join('');
}

/**
 * Starts an OpenAI-compatible chat completions endpoint on loopback, so the host runs its real
 * agent loop, tools and auxiliary requests without a provider or network. A request gets the
 * first reply from: the scripts (newest first), the queue when it offers tools, `DEFAULT_TEXT`.
 */
export async function startScriptedModel(): Promise<ScriptedModel> {
  const requests: ChatRequest[] = [];
  const responders: Responder[] = [];
  const queue: Reply[] = [];

  /** Chooses and streams the reply for one HTTP request. */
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
      reply = await responder(chat);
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
    /** See {@link ScriptedModel.script}. */
    script(responder) {
      responders.push(responder);
      return () => {
        const index = responders.indexOf(responder);
        if (index !== -1) responders.splice(index, 1);
      };
    },
    /** See {@link ScriptedModel.enqueue}. */
    enqueue(...replies) {
      queue.push(...replies);
    },
    /** See {@link ScriptedModel.close}. */
    close: () =>
      new Promise(resolve => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Writes one reply: an error body, or a completion streamed as server-sent events. */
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
  /** Writes one streamed completion chunk. */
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
  if (reply.reasoning) chunk({ role: 'assistant', reasoning_content: reply.reasoning });
  let usage = { input: 10, output: 5 };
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
    usage = reply.usage ?? usage;
  }
  response.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-contract',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'scripted',
      choices: [],
      usage: { prompt_tokens: usage.input, completion_tokens: usage.output, total_tokens: usage.input + usage.output },
    })}\n\n`,
  );
  response.end('data: [DONE]\n\n');
}

/** Config that makes the scripted endpoint serve two providers and be the default model. */
export function modelConfig(baseURL: string) {
  return {
    model: `${MODEL.providerID}/${MODEL.id}`,
    small_model: `${MODEL.providerID}/${MODEL.id}`,
    providers: {
      [MODEL.providerID]: {
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL, apiKey: 'contract' },
        models: { [MODEL.id]: {} },
      },
      [ALT_MODEL.providerID]: {
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL, apiKey: 'contract' },
        models: { [ALT_MODEL.id]: {} },
      },
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Host

type Sdk = Awaited<ReturnType<typeof import('@opencode/sdk').OpenCode.create>>;
type Session = Awaited<ReturnType<Sdk['sessions']['create']>>;
type SessionCreate = NonNullable<Parameters<Sdk['sessions']['create']>[0]>;
/** A plugin entry of the host config: a package path or name with its options. */
export type PluginEntry = { package: string; options?: unknown };

export interface HarnessOptions {
  /** Options for the built `@mastra/opencode` plugin. */
  options?: unknown;
  /** Leave the built plugin out, for probes that need a host without it. */
  withoutPlugin?: boolean;
  /** More package plugins, loaded after this one, such as the probe plugin. */
  packages?: PluginEntry[];
  /** In-process plugins, set up in every location. */
  plugins?: Plugin.Plugin[];
  /** Merged over the generated host config, for `agents` and other keys. */
  config?: Record<string, unknown>;
}

/** Execution end events. */
export type ExecutionEnd = Extract<
  OpenCodeEvent,
  { type: 'session.execution.succeeded' | 'session.execution.failed' | 'session.execution.interrupted' }
>;

/** A running harness host with its scripted model. */
export interface Harness {
  /** The in-process OpenCode host's client. */
  readonly sdk: Sdk;
  readonly model: ScriptedModel;
  /** Every event the host published, in arrival order. */
  readonly events: OpenCodeEvent[];
  /** A location under the test root; the directory is created. */
  location(name: string): { directory: string };
  /**
   * Waits until the named location has loaded its plugins and returns the one with `id`. A
   * location loads plugins lazily and lists none while it is cold.
   */
  plugin(name: string, id: string): Promise<PluginInfo>;
  /** Creates a session in the named location. */
  session(name: string, input?: Omit<SessionCreate, 'location'>): Promise<Session>;
  /** Sends a prompt and waits until that execution ends; returns the end event. */
  prompt(sessionID: string, text: string): Promise<ExecutionEnd>;
  /** Waits for an event of `type` that `matches` accepts, including ones already received. */
  waitFor<Type extends OpenCodeEvent['type']>(
    type: Type,
    matches?: (event: Extract<OpenCodeEvent, { type: Type }>) => boolean,
  ): Promise<Extract<OpenCodeEvent, { type: Type }>>;
  /** Stops the event reader, the host and the scripted model, in that order. */
  close(): Promise<void>;
}

/**
 * Starts the scripted model and an in-process OpenCode host that loads the built plugin from
 * this package, as a user's `opencode.json` would. The package must be fully built first
 * (`pnpm turbo build --filter=@mastra/opencode...`, which runs `build:lib` and `build:gui`); contract
 * tests never build, because parallel work shares `dist`.
 *
 * A test file must import this module before anything that loads `@opencode/sdk` or
 * `@opencode/plugin`: importing it replaces `process.env`, and the SDK reads its paths once.
 */
export async function startHarness(input: HarnessOptions = {}): Promise<Harness> {
  if (!input.withoutPlugin) {
    // The host loads the package as installed, with every part, so a partial build is a broken
    // package here.
    for (const file of BUILT_PARTS) {
      if (!existsSync(path.join(PACKAGE_DIR, file))) {
        throw new Error(`${file} is missing. Run the full build first: pnpm turbo build --filter=@mastra/opencode...`);
      }
    }
  }
  const model = await startScriptedModel();
  const { OpenCode } = await import('@opencode/sdk');
  const configDir = path.join(root, 'opencode-config');
  mkdirSync(configDir, { recursive: true });
  const plugins: PluginEntry[] = [
    ...(input.withoutPlugin ? [] : [{ package: PACKAGE_DIR, options: input.options }]),
    ...(input.packages ?? []),
  ];
  const content = { ...modelConfig(model.baseURL), plugins, ...input.config };
  let sdk: Sdk;
  try {
    sdk = await OpenCode.create({
      database: { path: ':memory:' },
      config: { directory: configDir, project: false, content: JSON.stringify(content) },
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
    /** See {@link Harness.location}. */
    location(name) {
      const directory = path.join(root, 'locations', name);
      mkdirSync(directory, { recursive: true });
      return { directory };
    },
    /** See {@link Harness.plugin}. */
    async plugin(name, id) {
      const location = harness.location(name);
      const list = await until(
        () => sdk.plugin.list({ location }),
        result => result.data.some(plugin => plugin.id === id),
      );
      return list.data.find(plugin => plugin.id === id)!;
    },
    /** See {@link Harness.session}. */
    session(name, rest = {}) {
      return sdk.sessions.create({ ...rest, location: harness.location(name) });
    },
    /** See {@link Harness.prompt}. */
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
    /** See {@link Harness.waitFor}. */
    waitFor(type, matches = () => true) {
      return until(
        () => events.find(event => event.type === type && matches(event as never)),
        found => found !== undefined,
      ) as never;
    },
    /** See {@link Harness.close}. */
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

/** Polls `read` until `accepts` holds, failing after `ms` with the last value. */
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

/**
 * The process-wide entry the built plugin keeps on `globalThis`, for diagnostics. `runtime` is
 * unset after the runtime disposed itself.
 */
export function sharedRuntime():
  | { runtime?: { registered: ReadonlyMap<string, readonly string[]>; disposed: boolean }; build: string }
  | undefined {
  return (globalThis as Record<symbol, never>)[Symbol.for('mastra-om')];
}

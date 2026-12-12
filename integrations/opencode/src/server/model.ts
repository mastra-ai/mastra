import { randomUUID } from 'node:crypto';
import type { MastraModelConfig } from '@mastra/core/llm';
import { RequestContext } from '@mastra/core/request-context';
import { isTransientLLMError } from '@mastra/memory/processors';
import type { ObservationalMemoryConfig } from '@mastra/memory/processors';
import type { Plugin } from '@opencode/plugin';
import type { SessionGenerate } from '@opencode/plugin/promise/session';
import { AGENT_IDS } from '../rpc.js';
import { forgetHelper, helperSession, helperState, reportRoleModel, resolveRoleModel } from './agents.js';
import type { HostModelRef, Role } from './agents.js';
import { warn, warnOnce } from './log.js';
import type { Cleanup, Runtime } from './runtime.js';

export type ObservationalMemoryModel = NonNullable<NonNullable<ObservationalMemoryConfig['observation']>['model']>;

/** Resolves once with the whole reply; nothing streams (core/src/session/generate.ts). */
type HostGenerateResult = Awaited<ReturnType<Plugin.Context['session']['generate']>>;

export type HostTokens = HostGenerateResult['tokens'];

/**
 * Generation keys of `options` (ai/src/schema/options.ts); other keys go to the provider body.
 * Config `agents.<id>.request` already applies there (core/src/config/plugin/agent.ts).
 */
type HostGenerationOptions = {
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
  seed?: number;
  stop?: string[];
};

interface PreparedRequest {
  role: Role;
  helperID: string;
  system: SessionGenerate['system'];
  messages: SessionGenerate['messages'];
  options: SessionGenerate['options'];
  /** Set by the hook once the request is in place; a reply to an unconsumed request is discarded. */
  consumed: boolean;
}

// On `runtime.shared`: one location's shim meets another location's `generate` hook.
export function nonces(runtime: Runtime): Map<string, PreparedRequest> {
  return runtime.shared('mastra-om.nonces', () => new Map<string, PreparedRequest>());
}

// Taken from what `@mastra/core` accepts, so the plugin needs no `@ai-sdk/provider` dependency.
type LanguageModelV2 = Extract<MastraModelConfig, { specificationVersion: 'v2'; id?: never }>;
type CallOptions = Parameters<LanguageModelV2['doStream']>[0];
type StreamResult = Awaited<ReturnType<LanguageModelV2['doStream']>>;
type StreamPart = StreamResult['stream'] extends ReadableStream<infer Part> ? Part : never;
type GenerateResult = Awaited<ReturnType<LanguageModelV2['doGenerate']>>;
type PromptMessage = CallOptions['prompt'][number];

// Fails to compile when a `@mastra/core` type change leaves no v2 model in `MastraModelConfig`.
const languageModelV2Exists: [LanguageModelV2] extends [never] ? never : true = true;
void languageModelV2Exists;

/** Key of the observed session id in the engine's `requestContext`; see {@link requestContextFor}. */
const SESSION_ID_KEY = 'mastra-om.sessionID';

const NONCE_PREFIX = 'mastra-om:nonce:';
const NONCE_PATTERN = /mastra-om:nonce:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

const TEXT_ID = 'text-0';
const KEEPALIVE_ID = 'keepalive-0';

// The engine abandons a call that streams nothing for 300 s (observational-memory/retry.ts:36) and
// resets that timer on `reasoning-delta` chunks (core llm-execution-step.ts:1196-1212). `generate`
// returns the reply whole, so empty reasoning deltas keep a slow call alive.
const KEEPALIVE_MS = 30_000;

// Inside `generate` OpenCode waits out retry-after gaps of up to 15 minutes and retries an
// unreachable host for an hour (core/src/model-retry.ts). Ten minutes fits a large call on a
// slow model and stops a stuck provider from holding a turn.
const CALL_DEADLINE_MS = 10 * 60_000;

const HOST_MESSAGE_LIMIT = 200;

/**
 * A `RequestContext` carrying `sessionID`. The turn driver passes it as `turn.requestContext` and
 * to every direct `observe`, `reflect`, `buffer` and `activate` call; without it the model fails.
 */
export function requestContextFor(sessionID: string): RequestContext {
  const context = new RequestContext();
  context.setRaw(SESSION_ID_KEY, sessionID);
  return context;
}

export function sessionIDFrom(context: RequestContext | undefined): string | undefined {
  const value = context?.getRaw(SESSION_ID_KEY);
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

const API_CALL_ERROR_MARKER = Symbol.for('vercel.ai.error.AI_APICallError');

/**
 * A final Observer or Reflector failure: `continue` absorbs it and the engine never retries it,
 * since `ctx.session.generate` already retried. The AI SDK `APICallError` marker makes the engine
 * accept it as a model failure (observational-memory/error.ts:11-30); nothing on it or its chain
 * passes `isTransientLLMError`. The host error stays off `cause`, because OpenCode's `AIError`
 * reports itself retryable; it is kept in `hostError` for logs.
 */
export class HostModelError extends Error {
  override readonly name = 'HostModelError';
  /** HTTP status of the host failure, only when the engine would not retry it. */
  readonly statusCode?: number;
  declare readonly hostError?: unknown;
  /** The first line of the host error's message. */
  declare readonly hostDetail?: string;

  constructor(role: Role, message: string, hostError?: unknown) {
    super(isTransientLLMError({ message }) ? networkMessage(role) : message);
    // Own properties: the engine reads the AI SDK marker with `hasOwnProperty`.
    Object.defineProperty(this, API_CALL_ERROR_MARKER, { value: true });
    Object.defineProperty(this, HOST_MODEL_ERROR_MARKER, { value: true });
    if (hostError !== undefined) {
      Object.defineProperty(this, 'hostError', { value: hostError });
      Object.defineProperty(this, 'hostDetail', { value: hostMessage(hostError) });
    }
    const status = hostError === undefined ? undefined : failureStatus(hostError);
    if (status !== undefined && !isTransientLLMError({ statusCode: status })) this.statusCode = status;
  }
}

// `instanceof` fails across the module copies of different locations, so a symbol marks the error.
const HOST_MODEL_ERROR_MARKER = Symbol.for('mastra-om.host-model-error');

/** The {@link HostModelError} in `error` or its `cause`/`error` chain, such as inside `OmModelExecutionError`. */
export function findHostModelError(error: unknown): HostModelError | undefined {
  const seen = new Set<object>();
  let current: unknown = error;
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    if (Object.prototype.hasOwnProperty.call(current, HOST_MODEL_ERROR_MARKER)) return current as HostModelError;
    seen.add(current);
    const record = current as { cause?: unknown; error?: unknown };
    current = record.cause ?? record.error;
  }
  return undefined;
}

function networkMessage(role: Role): string {
  return `The ${role} model call failed because the provider could not be reached or the connection dropped. Check your network and the provider's status.`;
}

function hostMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const line = text.split(/\r?\n/, 1)[0] ?? '';
  return line.length > HOST_MESSAGE_LIMIT ? `${line.slice(0, HOST_MESSAGE_LIMIT - 3)}...` : line;
}

/**
 * Registers the `generate` hook that swaps a shim request's nonce prompt for the prepared request.
 * It takes no session mutex: a blocking Observer call runs while the `context` hook holds it.
 */
export async function register(ctx: Plugin.Context, runtime: Runtime): Promise<Cleanup> {
  const registration = await ctx.session.hook('generate', event => {
    try {
      rewriteGenerate(runtime, event);
    } catch (error) {
      warn("Could not prepare an Observational Memory model request; that call's reply is discarded", error);
    }
  });
  return () => registration.dispose();
}

/**
 * Puts the prepared request in place of a shim call's nonce prompt and marks it consumed. Unknown
 * nonces, and nonces seen on another session than their helper, stay untouched.
 */
function rewriteGenerate(runtime: Runtime, event: SessionGenerate): boolean {
  const prompt = generatePrompt(event.messages);
  // Another plugin's hook may have edited the prompt first, so the nonce is searched for.
  const nonce = prompt === undefined ? undefined : NONCE_PATTERN.exec(prompt)?.[0];
  if (nonce === undefined) return false;
  const prepared = nonces(runtime).get(nonce);
  if (prepared === undefined || prepared.helperID !== event.sessionID) return false;
  try {
    // Copies, so a later hook editing the event cannot change a retry of the same call.
    event.system = structuredClone(prepared.system);
    event.messages = structuredClone(prepared.messages);
    event.options = structuredClone(prepared.options);
    event.tools = {};
  } catch (error) {
    // Left unconsumed, so the shim discards the reply.
    warn(
      `Could not prepare an Observational Memory model request; the ${prepared.role} call for this turn is skipped`,
      error,
    );
    return false;
  }
  prepared.consumed = true;
  return true;
}

/**
 * The dynamic model function the engine calls for a role, reading the session from its
 * `requestContext`. It never throws: the engine resolves models outside the code that absorbs
 * model failures (observer-runner.ts:333-343), so a failure becomes a shim that fails in `doStream`.
 */
export function roleModel(role: Role, runtime: Runtime): ObservationalMemoryModel {
  return roleModelFunction(role, runtime);
}

/** {@link roleModel} with its precise type, for a Mastra `Agent`. */
function roleModelFunction(
  role: Role,
  runtime: Runtime,
): (args: { requestContext: RequestContext }) => Promise<LanguageModelV2> {
  return async ({ requestContext }) => {
    const sessionID = sessionIDFrom(requestContext);
    const ctx = sessionID === undefined ? undefined : runtime.ctxFor(sessionID);
    if (sessionID === undefined || ctx === undefined) return createShim(runtime, role, sessionID);
    try {
      const resolved = await resolveRoleModel(ctx, role, sessionID);
      reportRoleModel(runtime, sessionID, role, resolved);
      return createShim(runtime, role, sessionID, resolved.ref);
    } catch {
      return createShim(runtime, role, sessionID);
    }
  };
}

interface ReadyCall {
  sessionID: string;
  helperID: string;
  nonce: string;
  prepared: PreparedRequest;
}

function createShim(runtime: Runtime, role: Role, sessionID: string | undefined, ref?: HostModelRef): LanguageModelV2 {
  return {
    specificationVersion: 'v2',
    provider: ref?.providerID ?? 'opencode',
    modelId: ref?.id ?? role,
    supportedUrls: {},
    async doGenerate(options): Promise<GenerateResult> {
      const ready = await prepareCall(runtime, role, sessionID, ref, options);
      const result = await sendCall(runtime, role, ready, options.abortSignal);
      return {
        content: [{ type: 'text', text: result.text }],
        finishReason: 'stop',
        usage: toV2Usage(result.tokens),
        warnings: [],
      };
    },
    async doStream(options): Promise<StreamResult> {
      const ready = await prepareCall(runtime, role, sessionID, ref, options);
      const result = sendCall(runtime, role, ready, options.abortSignal);
      let timer: ReturnType<typeof setInterval> | undefined;
      // The agent cancels the stream on abort; nothing may be enqueued after that.
      let cancelled = false;
      const stream = new ReadableStream<StreamPart>({
        start(controller) {
          const emit = (...parts: StreamPart[]) => {
            if (cancelled) return;
            for (const part of parts) controller.enqueue(part);
          };
          emit({ type: 'stream-start', warnings: [] });
          let reasoning = false;
          timer = setInterval(() => {
            if (!reasoning) emit({ type: 'reasoning-start', id: KEEPALIVE_ID });
            reasoning = true;
            emit({ type: 'reasoning-delta', id: KEEPALIVE_ID, delta: '' });
          }, KEEPALIVE_MS);
          timer.unref?.();
          result.then(
            reply => {
              clearInterval(timer);
              if (reasoning) emit({ type: 'reasoning-end', id: KEEPALIVE_ID });
              emit(
                { type: 'text-start', id: TEXT_ID },
                { type: 'text-delta', id: TEXT_ID, delta: reply.text },
                { type: 'text-end', id: TEXT_ID },
                { type: 'finish', finishReason: 'stop', usage: toV2Usage(reply.tokens) },
              );
              if (!cancelled) controller.close();
            },
            (error: unknown) => {
              clearInterval(timer);
              emit({ type: 'error', error });
              if (!cancelled) controller.close();
            },
          );
        },
        cancel() {
          cancelled = true;
          clearInterval(timer);
        },
      });
      return { stream };
    },
  } satisfies LanguageModelV2;
}

async function prepareCall(
  runtime: Runtime,
  role: Role,
  sessionID: string | undefined,
  known: HostModelRef | undefined,
  options: CallOptions,
): Promise<ReadyCall> {
  const signal = options.abortSignal;
  throwIfAborted(signal);
  if (sessionID === undefined) {
    throw new HostModelError(role, `The ${role} call carried no session id. This is a plugin bug; please report it.`);
  }
  const ctx = runtime.ctxFor(sessionID);
  if (ctx === undefined) {
    throw new HostModelError(
      role,
      `The ${role} cannot run for session ${sessionID} until OpenCode serves it again. Send a message in the session to retry.`,
    );
  }
  if (helperState(runtime).deleted.has(sessionID)) throw deletedError(role, sessionID);
  const request = toHostRequest(role, options);

  let ref = known;
  if (ref === undefined) {
    try {
      const resolved = await resolveRoleModel(ctx, role, sessionID);
      reportRoleModel(runtime, sessionID, role, resolved);
      ref = resolved.ref;
    } catch (error) {
      throwIfAborted(signal);
      const reason = hostMessage(error).replace(/\.?$/, '.');
      throw new HostModelError(
        role,
        `The ${role} model could not be chosen: ${reason} Check agents.${AGENT_IDS[role]}.model in opencode.json.`,
        error,
      );
    }
  }
  throwIfAborted(signal);

  let helperID: string;
  try {
    helperID = await helperSession(ctx, runtime, sessionID, role, ref);
  } catch (error) {
    throwIfAborted(signal);
    if (helperState(runtime).deleted.has(sessionID)) throw deletedError(role, sessionID);
    throw new HostModelError(
      role,
      `Could not create the hidden ${role} session for ${sessionID}: ${hostMessage(error)}. Memory retries on the next message.`,
      error,
    );
  }
  throwIfAborted(signal);

  const nonce = `${NONCE_PREFIX}${randomUUID()}`;
  const prepared: PreparedRequest = { role, helperID, ...request, consumed: false };
  nonces(runtime).set(nonce, prepared);
  return { sessionID, helperID, nonce, prepared };
}

async function sendCall(
  runtime: Runtime,
  role: Role,
  ready: ReadyCall,
  signal: AbortSignal | undefined,
): Promise<HostGenerateResult> {
  const { sessionID } = ready;
  // A controlled timer rather than `AbortSignal.timeout`, which fake timers cannot drive.
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(new DOMException('The call deadline passed.', 'TimeoutError')),
    CALL_DEADLINE_MS,
  );
  timer.unref?.();
  const combined = signal === undefined ? deadline.signal : AbortSignal.any([signal, deadline.signal]);
  try {
    const ctx = runtime.ctxFor(sessionID);
    if (ctx === undefined) {
      throw new HostModelError(
        role,
        `The ${role} cannot run for session ${sessionID} until OpenCode serves it again. Send a message in the session to retry.`,
      );
    }
    let result: HostGenerateResult;
    try {
      result = await ctx.session.generate({ sessionID: ready.helperID, prompt: ready.nonce }, { signal: combined });
    } catch (error) {
      // The caller's abort wins over the deadline.
      throwIfAborted(signal);
      if (deadline.signal.aborted) {
        throw new HostModelError(
          role,
          `The ${role} model call took longer than 10 minutes and was stopped. If it keeps happening, set a faster model under agents.${AGENT_IDS[role]}.model.`,
        );
      }
      // The helper may be the cause (deleted from outside); the next call checks it again.
      forgetHelper(runtime, sessionID, role);
      throw new HostModelError(role, `The ${role} model call failed: ${hostMessage(error)}`, error);
    }
    // An unconsumed request means the model answered the bare nonce.
    if (!ready.prepared.consumed) {
      throw new HostModelError(
        role,
        `Another plugin changed the ${role} request before it reached the model, so the reply was discarded. Check plugins that use the generate hook.`,
      );
    }
    return result;
  } finally {
    clearTimeout(timer);
    nonces(runtime).delete(ready.nonce);
  }
}

function deletedError(role: Role, sessionID: string): HostModelError {
  return new HostModelError(role, `The ${role} was skipped because session ${sessionID} was deleted.`);
}

// System messages, wherever they appear, become system parts in order: the hook request has one
// place for system text. Only text is sent; the preset keeps attachments, tools and reasoning out
// of Observer and Reflector calls, so other parts are dropped with a warning. Provider options are
// left out (see `HostGenerationOptions`). A list that does not end with user text is a final failure.
function toHostRequest(role: Role, options: CallOptions): Omit<PreparedRequest, 'role' | 'helperID' | 'consumed'> {
  const system: PreparedRequest['system'] = [];
  const messages: PreparedRequest['messages'] = [];
  const dropped = new Set<string>();
  for (const message of options.prompt) {
    if (message.role === 'system') {
      if (message.content.length > 0) system.push({ type: 'text', text: message.content });
      continue;
    }
    if (message.role === 'tool') {
      dropped.add('tool result');
      continue;
    }
    const texts = textParts(message, dropped);
    if (texts.length === 0) continue;
    messages.push(message.role === 'user' ? { role: 'user', content: texts } : { role: 'assistant', content: texts });
  }
  if (options.tools !== undefined && options.tools.length > 0) dropped.add('tool definitions');
  if (options.responseFormat?.type === 'json') dropped.add('JSON response format');
  if (dropped.size > 0) {
    warnOnce(`Observational Memory requests carry text only; dropped: ${[...dropped].sort().join(', ')}`);
  }
  if (messages.at(-1)?.role !== 'user') {
    throw new HostModelError(
      role,
      `The ${role} request had no user text to send. This is a plugin bug; please report it.`,
    );
  }
  return { system, messages, options: generationOptions(options) };
}

function textParts(
  message: Extract<PromptMessage, { role: 'user' | 'assistant' }>,
  dropped: Set<string>,
): Array<{ type: 'text'; text: string }> {
  const texts: Array<{ type: 'text'; text: string }> = [];
  for (const part of message.content) {
    if (part.type === 'text') {
      if (part.text.length > 0) texts.push({ type: 'text', text: part.text });
    } else {
      dropped.add(part.type);
    }
  }
  return texts;
}

/**
 * The `generate` prompt is the last user message (core/src/session/generate.ts). Another plugin's
 * hook may have added parts, so all its text parts are joined.
 */
function generatePrompt(
  messages: ReadonlyArray<{ role: string; content: ReadonlyArray<unknown> }>,
): string | undefined {
  const last = messages.at(-1);
  if (last?.role !== 'user') return undefined;
  const texts: string[] = [];
  for (const part of last.content) {
    if (typeof part === 'object' && part !== null && 'type' in part && part.type === 'text' && 'text' in part) {
      if (typeof part.text === 'string') texts.push(part.text);
    }
  }
  return texts.join('\n');
}

/** OpenCode's `input` excludes cache tokens and `output` excludes reasoning (core/src/session/usage.ts). */
function toV2Usage(tokens: HostTokens): {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  reasoningTokens: number;
  cachedInputTokens: number;
} {
  const inputTokens = tokens.input + tokens.cache.read + tokens.cache.write;
  const outputTokens = tokens.output + tokens.reasoning;
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    reasoningTokens: tokens.reasoning,
    cachedInputTokens: tokens.cache.read,
  };
}

/**
 * The HTTP status of a failed `generate`: `AIError.status` (ai/src/schema/errors.ts), `statusCode`
 * or `response.status`. `generate` has already retried it (core/src/model-retry.ts).
 */
function failureStatus(error: unknown): number | undefined {
  const seen = new Set<object>();
  const queue: unknown[] = [error];
  while (queue.length > 0) {
    const current = queue.shift();
    if (typeof current !== 'object' || current === null || seen.has(current)) continue;
    seen.add(current);
    const record = current as Record<string, unknown>;
    const status = httpStatus(record.status) ?? httpStatus(record.statusCode) ?? responseStatus(record.response);
    if (status !== undefined) return status;
    queue.push(record.cause, record.error);
  }
  return undefined;
}

function httpStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

function responseStatus(value: unknown): number | undefined {
  return typeof value === 'object' && value !== null ? httpStatus((value as { status?: unknown }).status) : undefined;
}

function generationOptions(options: CallOptions): HostGenerationOptions {
  const result: HostGenerationOptions = {};
  if (options.maxOutputTokens !== undefined) result.maxTokens = options.maxOutputTokens;
  if (options.temperature !== undefined) result.temperature = options.temperature;
  if (options.topP !== undefined) result.topP = options.topP;
  if (options.topK !== undefined) result.topK = options.topK;
  if (options.frequencyPenalty !== undefined) result.frequencyPenalty = options.frequencyPenalty;
  if (options.presencePenalty !== undefined) result.presencePenalty = options.presencePenalty;
  if (options.seed !== undefined) result.seed = options.seed;
  if (options.stopSequences !== undefined && options.stopSequences.length > 0) result.stop = [...options.stopSequences];
  return result;
}

// Thrown unwrapped: the engine tells a cancellation from a failure by the abort reason.
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted !== true) return;
  throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

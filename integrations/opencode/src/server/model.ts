import { randomUUID } from 'node:crypto';
import type { MastraModelConfig } from '@mastra/core/llm';
import { RequestContext } from '@mastra/core/request-context';
import type { Plugin } from '@opencode/plugin';
import { failureDetails, generatePrompt, toV2Usage } from '../host/model-path.js';
import type { HostGenerationOptions, HostModelRef } from '../host/model-path.js';
import type { GenerateEvent } from '../host/session-hooks.js';
import { forgetHelper, helperSession, reportRoleModel, resolveRoleModel } from './agents.js';
import type { ObservationalMemoryModel, Register, Role, Runtime } from './contracts.js';
import { warn, warnOnce } from './log.js';
import { nonces } from './model-state.js';
import type { PreparedRequest } from './model-state.js';

// The AI SDK v2 model types, taken from what `@mastra/core` accepts as a model so the plugin
// needs no `@ai-sdk/provider` dependency. The `id?: never` member drops Mastra's wrapped variant.
type LanguageModelV2 = Extract<MastraModelConfig, { specificationVersion: 'v2'; id?: never }>;
type CallOptions = Parameters<LanguageModelV2['doStream']>[0];
type StreamResult = Awaited<ReturnType<LanguageModelV2['doStream']>>;
type StreamPart = StreamResult['stream'] extends ReadableStream<infer Part> ? Part : never;
type GenerateResult = Awaited<ReturnType<LanguageModelV2['doGenerate']>>;
type PromptMessage = CallOptions['prompt'][number];

/**
 * Key of the observed session id in the engine's `requestContext`. The turn driver sets it with
 * {@link requestContextFor}; the dynamic model functions read it to find the session to serve.
 */
export const SESSION_ID_KEY = 'mastra-om.sessionID';

/** Prefix of the nonce that marks a shim request in a `generate` prompt. */
const NONCE_PREFIX = 'mastra-om:nonce:';
/** A nonce: the prefix and a random UUID. */
const NONCE_PATTERN = /mastra-om:nonce:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

/** The text part id of the single text block the shim streams. */
const TEXT_ID = 'text-0';

/**
 * A `RequestContext` carrying `sessionID`, for `turn.requestContext` and every direct call to
 * `om.observe`, `om.reflect`, `om.buffer` and `om.activate`. Without it the model functions
 * cannot tell which session a call belongs to and fail.
 */
export function requestContextFor(sessionID: string): RequestContext {
  const context = new RequestContext();
  context.setRaw(SESSION_ID_KEY, sessionID);
  return context;
}

/** The observed session id in a request context, if one was set. */
export function sessionIDFrom(context: RequestContext | undefined): string | undefined {
  const value = context?.getRaw(SESSION_ID_KEY);
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** The own-property marker the AI SDK puts on `APICallError` instances. */
const API_CALL_ERROR_MARKER = Symbol.for('vercel.ai.error.AI_APICallError');

/**
 * An Observer or Reflector call that failed in OpenCode, shaped like the AI SDK's
 * `APICallError`. `@ai-sdk/provider` is not a dependency of this package and `@mastra/core` does
 * not re-export the class, so the shape is built here.
 *
 * The shape decides how the engine treats the failure. With `failurePolicy: 'continue'` the
 * Observer and Reflector absorb only errors `isOmModelExecutionFailure` accepts: transient ones,
 * or ones whose chain holds the marker as an own property set to `true`
 * (packages/memory/src/processors/observational-memory/error.ts:11-30, observer-runner.ts:444,
 * reflector-runner.ts:591). Anything else leaves `prepare()` and fails the `context` call's
 * engine step. `withRetry` retries when `isTransientLLMError` holds: a `statusCode` of 408, 425,
 * 429 or 5xx, `isRetryable === true`, or a transient message on the chain (retry.ts:143-222).
 */
export class HostModelError extends Error {
  override readonly name = 'HostModelError';
  /** HTTP status of the provider response, when the host failure came from one. */
  readonly statusCode?: number;
  /** Whether sending the call again may succeed. */
  readonly isRetryable: boolean;
  declare readonly [API_CALL_ERROR_MARKER]: true;

  /**
   * Wraps `cause`. The status comes from the cause; `retryable` overrides the cause's verdict
   * where the shim knows better, such as a missing session id.
   */
  constructor(message: string, cause?: unknown, retryable?: boolean) {
    super(message, cause === undefined ? undefined : { cause });
    // Set on the instance: the engine checks it with `hasOwnProperty`, so a class field declared
    // on the prototype would not count.
    Object.defineProperty(this, API_CALL_ERROR_MARKER, { value: true });
    const details = cause === undefined ? {} : failureDetails(cause);
    if (details.status !== undefined) this.statusCode = details.status;
    this.isRetryable = retryable ?? details.retryable ?? isRetryableStatus(details.status);
  }
}

/** The HTTP statuses the engine's retry treats as transient (retry.ts:143-146). */
function isRetryableStatus(status: number | undefined): boolean {
  if (status === undefined) return false;
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

/**
 * Registers the `generate` hook that swaps a shim request's nonce prompt for the request the
 * shim prepared. The hook takes no session mutex: a blocking Observer call runs while the
 * observed session's `context` hook holds that session's mutex.
 */
export const register: Register = async (ctx, runtime) => {
  const registration = await ctx.session.hook('generate', event => {
    try {
      rewriteGenerate(runtime, event);
    } catch (error) {
      warn('Preparing an Observational Memory request failed', error);
    }
  });
  return () => registration.dispose();
};

/**
 * Puts the prepared request in place of a shim call's nonce prompt. Requests without a known
 * nonce, or on another session than the one the nonce was issued for, stay untouched.
 */
export function rewriteGenerate(runtime: Runtime, event: GenerateEvent): boolean {
  const prompt = generatePrompt(event.messages);
  // Searched for, not compared whole: another plugin's hook may have edited the prompt first.
  const nonce = prompt === undefined ? undefined : NONCE_PATTERN.exec(prompt)?.[0];
  if (nonce === undefined) return false;
  const prepared = nonces(runtime).get(nonce);
  if (prepared === undefined || prepared.helperID !== event.sessionID) return false;
  // Copies, so a later hook editing the event cannot change a retry of the same call.
  event.system = structuredClone(prepared.system);
  event.messages = structuredClone(prepared.messages);
  event.options = structuredClone(prepared.options);
  event.tools = {};
  return true;
}

/**
 * The dynamic model function the engine calls for a role. It reads the observed session from the
 * engine's `requestContext`, resolves the role's model and returns a model that runs on that
 * session's helper. Resolving here, before the call, gives the engine the real provider and
 * model id for token counting, tracing and its compression defaults.
 *
 * It never throws. The engine resolves the model outside the code that turns provider failures
 * into absorbable ones (observer-runner.ts:333-343), so a failure here would fail the `context`
 * call's engine step. A missing session, location or model instead becomes a shim that resolves
 * again inside `doStream` and fails there as a {@link HostModelError}.
 */
export function roleModel(role: Role, runtime: Runtime): ObservationalMemoryModel {
  return roleModelFunction(role, runtime);
}

/** {@link roleModel} with its precise type, for callers that hand it to a Mastra `Agent`. */
export function roleModelFunction(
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
      // `doStream` resolves again and reports the failure where the engine can absorb it.
      return createShim(runtime, role, sessionID);
    }
  };
}

/**
 * A language model that sends each call through `ctx.session.generate` on the session's helper.
 * The reply arrives whole, so `doStream` emits it as one text block. Without `ref`, every call
 * resolves the role's model first.
 */
export function createShim(
  runtime: Runtime,
  role: Role,
  sessionID: string | undefined,
  ref?: HostModelRef,
): LanguageModelV2 {
  const call = (options: CallOptions) => generateOnHelper(runtime, role, sessionID, ref, options);
  return {
    specificationVersion: 'v2',
    provider: ref?.providerID ?? 'opencode',
    modelId: ref?.id ?? role,
    supportedUrls: {},
    /** Runs the call and returns the reply as one text part. */
    async doGenerate(options): Promise<GenerateResult> {
      const result = await call(options);
      return {
        content: [{ type: 'text', text: result.text }],
        finishReason: 'stop',
        usage: toV2Usage(result.tokens),
        warnings: [],
      };
    },
    /** Runs the call and streams the reply as one text block, as the Observer's `agent.stream` expects. */
    async doStream(options): Promise<StreamResult> {
      const result = await call(options);
      const parts: StreamPart[] = [
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: TEXT_ID },
        { type: 'text-delta', id: TEXT_ID, delta: result.text },
        { type: 'text-end', id: TEXT_ID },
        { type: 'finish', finishReason: 'stop', usage: toV2Usage(result.tokens) },
      ];
      const stream = new ReadableStream<StreamPart>({
        /** Enqueues the finished reply; nothing arrives later. */
        start(controller) {
          for (const part of parts) controller.enqueue(part);
          controller.close();
        },
      });
      return { stream };
    },
  };
}

/**
 * One call on the helper session: resolves the model when needed, registers the nonce, runs
 * `generate`, and always drops the nonce. Every failure other than an abort is a
 * {@link HostModelError}; an abort rethrows the signal's reason, which the engine neither retries
 * nor absorbs.
 */
async function generateOnHelper(
  runtime: Runtime,
  role: Role,
  sessionID: string | undefined,
  known: HostModelRef | undefined,
  options: CallOptions,
): Promise<{ text: string; tokens: Awaited<ReturnType<Plugin.Context['session']['generate']>>['tokens'] }> {
  const signal = options.abortSignal;
  throwIfAborted(signal);
  if (sessionID === undefined) {
    throw new HostModelError(
      `The ${role} was called without an OpenCode session id in its request context. Pass requestContextFor(sessionID).`,
      undefined,
      false,
    );
  }
  const ctx = runtime.ctxFor(sessionID);
  if (ctx === undefined) {
    throw new HostModelError(`The ${role} has no OpenCode location to run session ${sessionID} in.`, undefined, false);
  }

  let ref = known;
  if (ref === undefined) {
    try {
      const resolved = await resolveRoleModel(ctx, role, sessionID);
      reportRoleModel(runtime, sessionID, role, resolved);
      ref = resolved.ref;
    } catch (error) {
      throwIfAborted(signal);
      throw new HostModelError(`Resolving the ${role} model for ${sessionID} failed: ${message(error)}`, error);
    }
  }
  throwIfAborted(signal);

  let helperID: string;
  try {
    helperID = await helperSession(ctx, runtime, sessionID, role, ref);
  } catch (error) {
    throwIfAborted(signal);
    throw new HostModelError(`Creating the ${role} helper session for ${sessionID} failed: ${message(error)}`, error);
  }
  throwIfAborted(signal);

  const nonce = `${NONCE_PREFIX}${randomUUID()}`;
  const pending = nonces(runtime);
  pending.set(nonce, { helperID, ...toHostRequest(options) });
  try {
    return await ctx.session.generate(
      { sessionID: helperID, prompt: nonce },
      signal === undefined ? undefined : { signal },
    );
  } catch (error) {
    throwIfAborted(signal);
    // The helper may be the cause (deleted from outside); the next call checks it again.
    forgetHelper(runtime, sessionID, ref);
    throw new HostModelError(`The ${role} call through OpenCode failed: ${message(error)}`, error);
  } finally {
    pending.delete(nonce);
  }
}

/**
 * Converts the engine's prompt to an OpenCode request. System messages become system parts;
 * user and assistant messages keep their text parts.
 *
 * Other parts are dropped. The Observer and Reflector send text only: the preset sets
 * `observeAttachments: false`, and they run with one step and no tools, so file, reasoning,
 * tool call and tool result parts do not occur. Dropping them keeps a stray part from failing
 * the request on a provider without that capability; a warning names what was dropped.
 *
 * `providerOptions` are left out: Mastra keys them by AI SDK provider, OpenCode's native options
 * are provider body keys, and `agents.<role>.request` already sets them natively.
 */
export function toHostRequest(options: CallOptions): Omit<PreparedRequest, 'helperID'> {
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
  return { system, messages, options: generationOptions(options) };
}

/** The text parts of a user or assistant message; other part types are recorded in `dropped`. */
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

/** The engine's generation settings under OpenCode's names. */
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

/**
 * Throws the abort reason when `signal` fired. The engine tells a cancellation from a failure by
 * that reason (an `AbortError`, or its own idle timeout error), so it is thrown unwrapped.
 */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted !== true) return;
  throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

/** The message of an unknown thrown value. */
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

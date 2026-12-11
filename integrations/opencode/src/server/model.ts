import { createHash, randomUUID } from 'node:crypto';
import type { MastraModelConfig } from '@mastra/core/llm';
import { RequestContext } from '@mastra/core/request-context';
import { failureStatus, generatePrompt, toV2Usage } from '../host/model-path.js';
import type { HostGenerateResult, HostGenerationOptions, HostModelRef } from '../host/model-path.js';
import type { GenerateEvent } from '../host/session-hooks.js';
import { forgetHelper, helperSession, reportRoleModel, resolveRoleModel } from './agents.js';
import type { ObservationalMemoryModel, Register, Role, Runtime } from './contracts.js';
import { warn, warnOnce } from './log.js';
import { helperState, nonces, timedOut } from './model-state.js';
import type { PreparedRequest } from './model-state.js';

// The AI SDK v2 model types, taken from what `@mastra/core` accepts as a model so the plugin
// needs no `@ai-sdk/provider` dependency. The `id?: never` member drops Mastra's wrapped variant.
type LanguageModelV2 = Extract<MastraModelConfig, { specificationVersion: 'v2'; id?: never }>;
type CallOptions = Parameters<LanguageModelV2['doStream']>[0];
type StreamResult = Awaited<ReturnType<LanguageModelV2['doStream']>>;
type StreamPart = StreamResult['stream'] extends ReadableStream<infer Part> ? Part : never;
type GenerateResult = Awaited<ReturnType<LanguageModelV2['doGenerate']>>;
type PromptMessage = CallOptions['prompt'][number];

// Fails to compile when a `@mastra/core` type change leaves no v2 model in `MastraModelConfig`.
const languageModelV2Exists: [LanguageModelV2] extends [never] ? never : true = true;
void languageModelV2Exists;

/**
 * Key of the observed session id in the engine's `requestContext`. The turn driver sets it with
 * {@link requestContextFor}; the dynamic model functions read it to find the session to serve.
 */
export const SESSION_ID_KEY = 'mastra-om.sessionID';

/** Prefix of the nonce that marks a shim request in a `generate` prompt. */
const NONCE_PREFIX = 'mastra-om:nonce:';
/** A nonce: the prefix and a random UUID. */
const NONCE_PATTERN = /mastra-om:nonce:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

/** Part ids of the blocks the shim streams. */
const TEXT_ID = 'text-0';
const KEEPALIVE_ID = 'keepalive-0';

/**
 * How often a pending call shows the engine it is alive. The engine abandons a model call that
 * streams nothing for 300 s (packages/memory/src/processors/observational-memory/retry.ts:36,
 * armed per attempt at retry.ts:300-345) and resets that timer from the agent's `onChunk`
 * (observer-runner.ts:409-421, reflector-runner.ts:555-557). The agent calls `onChunk` for
 * `reasoning-delta` parts (packages/core/src/loop/workflows/agentic-execution/llm-execution-step.ts:1196-1212).
 * `generate` returns the whole reply at once (`HostGenerateResult` in src/host/model-path.ts), so
 * while it runs the shim streams empty reasoning deltas: activity for the timer, no text for the
 * output parsers, which read `text` only. {@link CALL_DEADLINE_MS} bounds how long that lasts.
 */
const KEEPALIVE_MS = 30_000;

/**
 * The longest one `generate` call may run. The keepalive above stops the engine's idle timer from
 * ending a slow call, and inside `generate` OpenCode waits out `retry-after` gaps of up to 15
 * minutes and retries an unreachable host for up to an hour (packages/core/src/model-retry.ts:12,25-61),
 * so without a limit of its own a blocking observation could hold the session's `context` hook
 * for that long. Ten minutes leaves room for a large Observer or Reflector call on a slow model
 * and stops a stuck provider from holding a turn.
 */
const CALL_DEADLINE_MS = 10 * 60_000;

/** How long an idle-timeout abort keeps the engine's retry of the same request from running. */
const TIMED_OUT_TTL_MS = 15 * 60_000;

/** Longest host error text put into a user-visible message. */
const HOST_MESSAGE_LIMIT = 200;

/**
 * Message substrings the engine reads as a transient failure and retries
 * (packages/memory/src/processors/observational-memory/retry.ts:39-54,135-141).
 */
const TRANSIENT_SUBSTRINGS = [
  'terminated',
  'fetch failed',
  'econnreset',
  'econnrefused',
  'enotfound',
  'eai_again',
  'socket hang up',
  'network error',
  'request timed out',
  'request timeout',
  'connection reset',
  'connection closed',
  'finished with finishreason "other"',
];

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
 * An Observer or Reflector call that failed in OpenCode. It is final: the engine absorbs it under
 * `failurePolicy: 'continue'` and never retries it. `ctx.session.generate` has already retried a
 * retryable failure (see `failureStatus` in src/host/model-path.ts), so a second round of retries
 * in the engine would only hold the session's mutex longer.
 *
 * How the engine classifies it (paths under packages/memory/src/processors/observational-memory):
 * - `isOmModelExecutionFailure` (error.ts:11-30) first rules out aborts (`hasAbortInChain`,
 *   retry.ts:170-186: no `AbortError` name or `ABORT_ERR` code on this error or a `cause`/`error`
 *   it carries), then accepts the error because the AI SDK `APICallError` marker is an own
 *   property set to `true`. The runner then wraps it in `OmModelExecutionError`
 *   (observer-runner.ts:444-449, reflector-runner.ts:591-596), which `continue` absorbs.
 *   `@ai-sdk/provider` is not a dependency and `@mastra/core` does not re-export `APICallError`,
 *   so the marker is set here.
 * - `withRetry` (retry.ts:350-390) retries only when `isTransientLLMError` (retry.ts:197-222)
 *   holds, and it walks the error, its `cause` and its `error`. On none of them is there a
 *   transient message (retry.ts:135-141: a message holding one of those substrings is replaced by
 *   a fixed network message), a string `code` starting with `UND_ERR_`, a retryable `statusCode`
 *   or numeric `code` (retry.ts:143-156: `statusCode` is set only for a status the engine does
 *   not retry), or `isRetryable === true` (retry.ts:158-161: the property is never set).
 * - The host error stays off the `cause` chain: OpenCode's `AIError` reports `isRetryable` and a
 *   retryable status, which the walk would find. It is kept in the non-enumerable `hostError` for
 *   logs, with the first line of its message in `hostDetail`.
 *
 * Each location evaluates this module separately, so `instanceof` fails for an error built by
 * another location's copy; {@link findHostModelError} recognises it by a process-wide marker.
 */
export class HostModelError extends Error {
  override readonly name = 'HostModelError';
  /** HTTP status of the host failure, only when the engine would not retry it. */
  readonly statusCode?: number;
  /** The host's error, for logs; not a `cause`, so the engine does not read it. */
  declare readonly hostError?: unknown;
  /** The first line of the host error's message, for logs. */
  declare readonly hostDetail?: string;

  /**
   * Builds a final error; `hostError` only supplies a non-retryable status and the log detail. A
   * message the engine would read as transient is replaced by a fixed network message for `role`.
   */
  constructor(role: Role, message: string, hostError?: unknown) {
    super(isTransientText(message) ? networkMessage(role) : message);
    // Own properties: the engine reads the AI SDK marker with `hasOwnProperty`.
    Object.defineProperty(this, API_CALL_ERROR_MARKER, { value: true });
    Object.defineProperty(this, HOST_MODEL_ERROR_MARKER, { value: true });
    if (hostError !== undefined) {
      Object.defineProperty(this, 'hostError', { value: hostError });
      Object.defineProperty(this, 'hostDetail', { value: hostMessage(hostError) });
    }
    const status = hostError === undefined ? undefined : failureStatus(hostError);
    if (status !== undefined && !isRetryableStatus(status)) this.statusCode = status;
  }
}

/** Marks a {@link HostModelError} across the module copies of every location. */
const HOST_MODEL_ERROR_MARKER = Symbol.for('mastra-om.host-model-error');

/**
 * The plugin's final model failure in `error` or anything it wraps, or undefined. The engine
 * hands a failed Observer or Reflector call on wrapped in its own `OmModelExecutionError`
 * (`cause`), so a caller that wants to tell a final model failure from other errors, such as the
 * turn driver pausing after one, walks the chain with this.
 */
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

/** The HTTP statuses the engine retries (retry.ts:143-146). */
function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

/** Whether `text` holds a substring the engine reads as a transient failure. */
function isTransientText(text: string): boolean {
  const lower = text.toLowerCase();
  return TRANSIENT_SUBSTRINGS.some(substring => lower.includes(substring));
}

/** The message for a host failure that reads as a network problem. */
function networkMessage(role: Role): string {
  return `The ${role} model call failed because the provider could not be reached or the connection dropped. Check your network and the provider's status.`;
}

/** The first line of a host error's message, cut to {@link HOST_MESSAGE_LIMIT} characters. */
function hostMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const line = text.split(/\r?\n/, 1)[0] ?? '';
  return line.length > HOST_MESSAGE_LIMIT ? `${line.slice(0, HOST_MESSAGE_LIMIT - 3)}...` : line;
}

/**
 * Registers the `generate` hook that swaps a shim request's nonce prompt for the request the
 * shim prepared. The hook takes no session mutex: a blocking Observer call runs while the
 * observed session's `context` hook holds that session's mutex.
 */
export const register: Register = async (ctx, runtime) => {
  const registration = await ctx.session.hook(
    'generate',
    /** Never throws into OpenCode. */
    event => {
      try {
        rewriteGenerate(runtime, event);
      } catch (error) {
        warn("Could not prepare an Observational Memory model request; that call's reply is discarded", error);
      }
    },
  );
  /** Removes the hook when the location unloads. */
  return () => registration.dispose();
};

/**
 * Puts the prepared request in place of a shim call's nonce prompt and marks it consumed.
 * Requests without a known nonce, or on another session than the one the nonce was issued for,
 * stay untouched. Returns whether the request was replaced.
 */
export function rewriteGenerate(runtime: Runtime, event: GenerateEvent): boolean {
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
    // Left unconsumed, so the shim discards whatever the half-rewritten request returns.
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

/** A call that is ready to send: the helper, the nonce and the request the hook will put in. */
interface ReadyCall {
  sessionID: string;
  helperID: string;
  nonce: string;
  prepared: PreparedRequest;
  fingerprint: string;
}

/**
 * A language model that sends each call through `ctx.session.generate` on the role's helper.
 * Without `ref`, every call resolves the role's model first.
 */
function createShim(runtime: Runtime, role: Role, sessionID: string | undefined, ref?: HostModelRef): LanguageModelV2 {
  return {
    specificationVersion: 'v2',
    provider: ref?.providerID ?? 'opencode',
    modelId: ref?.id ?? role,
    supportedUrls: {},
    /** Runs the call and returns the reply as one text part. */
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
    /**
     * Prepares the call, then returns a stream at once: empty reasoning deltas keep the engine's
     * idle timer alive while `generate` runs (see {@link KEEPALIVE_MS}), then the reply follows
     * as one text block.
     */
    async doStream(options): Promise<StreamResult> {
      const ready = await prepareCall(runtime, role, sessionID, ref, options);
      const result = sendCall(runtime, role, ready, options.abortSignal);
      let timer: ReturnType<typeof setInterval> | undefined;
      // Set when the agent cancels the stream, which it does on abort; nothing may be enqueued after.
      let cancelled = false;
      const stream = new ReadableStream<StreamPart>({
        /** Starts the keepalive and settles the stream when `generate` does. */
        start(controller) {
          /** Enqueues parts unless the reader is gone. */
          const emit = (...parts: StreamPart[]) => {
            if (cancelled) return;
            for (const part of parts) controller.enqueue(part);
          };
          emit({ type: 'stream-start', warnings: [] });
          let reasoning = false;
          timer = setInterval(
            /** Shows the engine the call is alive. */
            () => {
              if (!reasoning) emit({ type: 'reasoning-start', id: KEEPALIVE_ID });
              reasoning = true;
              emit({ type: 'reasoning-delta', id: KEEPALIVE_ID, delta: '' });
            },
            KEEPALIVE_MS,
          );
          timer.unref?.();
          result.then(
            /** Emits the whole reply. */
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
            /** Ends the stream with the failure, which the agent reports as the call's error. */
            (error: unknown) => {
              clearInterval(timer);
              emit({ type: 'error', error });
              if (!cancelled) controller.close();
            },
          );
        },
        /** Stops the keepalive when the agent stops reading. */
        cancel() {
          cancelled = true;
          clearInterval(timer);
        },
      });
      return { stream };
    },
  } satisfies LanguageModelV2;
}

/**
 * Everything before `generate`: checks the session and location, resolves the model when the
 * shim has none, finds the role's helper, converts the request and registers the nonce. Every
 * failure other than an abort is a final {@link HostModelError}.
 */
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
  const fingerprint = fingerprintOf(role, sessionID, request);
  const abandoned = timedOut(runtime);
  const since = abandoned.get(fingerprint);
  if (since !== undefined) {
    abandoned.delete(fingerprint);
    // The engine is retrying a call it abandoned on its idle timeout; running it again would
    // most likely be abandoned the same way. The engine's timeout is not exported, so the
    // message names no duration.
    if (Date.now() - since < TIMED_OUT_TTL_MS) {
      throw new HostModelError(
        role,
        `The ${role} model did not reply in time, so this call was skipped. If it keeps happening, set a faster model under agents.${role}.model.`,
      );
    }
  }

  let ref = known;
  if (ref === undefined) {
    try {
      const resolved = await resolveRoleModel(ctx, role, sessionID);
      reportRoleModel(runtime, sessionID, role, resolved);
      ref = resolved.ref;
    } catch (error) {
      throwIfAborted(signal);
      throw new HostModelError(role, `The ${role} model could not be chosen: ${hostMessage(error)}`, error);
    }
  }
  throwIfAborted(signal);

  let helperID: string;
  try {
    helperID = await helperSession(ctx, runtime, sessionID, role, ref);
  } catch (error) {
    throwIfAborted(signal);
    // The parent can be deleted while its helper is looked up or created.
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
  return { sessionID, helperID, nonce, prepared, fingerprint };
}

/**
 * Runs `generate` for a prepared call and always drops its nonce. A reply to a request the hook
 * did not replace is discarded: it answered the bare nonce, not the engine's prompt.
 */
async function sendCall(
  runtime: Runtime,
  role: Role,
  ready: ReadyCall,
  signal: AbortSignal | undefined,
): Promise<HostGenerateResult> {
  const { sessionID } = ready;
  // The call's own deadline, on top of the caller's signal; see CALL_DEADLINE_MS.
  const deadline = new AbortController();
  const timer = setTimeout(
    /** Stops the host call once the deadline passes. */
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
      rememberTimeout(runtime, ready.fingerprint, signal);
      // The caller's abort wins: it stays an abort, even when the deadline passed at the same time.
      throwIfAborted(signal);
      if (deadline.signal.aborted) {
        throw new HostModelError(
          role,
          `The ${role} model call took longer than 10 minutes and was stopped. If it keeps happening, set a faster model under agents.${role}.model.`,
        );
      }
      // The helper may be the cause (deleted from outside); the next call checks it again.
      forgetHelper(runtime, sessionID, role);
      throw new HostModelError(role, `The ${role} model call failed: ${hostMessage(error)}`, error);
    }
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

/** The final failure of a call for an observed session that was deleted. */
function deletedError(role: Role, sessionID: string): HostModelError {
  return new HostModelError(role, `The ${role} was skipped because session ${sessionID} was deleted.`);
}

/**
 * Records a call the engine abandoned on its idle timeout. The engine aborts with its own
 * `OmModelCallTimeoutError` as the reason (retry.ts:323-330) and retries it, since that error is
 * retryable (retry.ts:64-71); the record lets {@link prepareCall} fail the retry at once.
 */
function rememberTimeout(runtime: Runtime, fingerprint: string, signal: AbortSignal | undefined): void {
  const reason: unknown = signal?.aborted ? signal.reason : undefined;
  if (!(reason instanceof Error) || reason.name !== 'OmModelCallTimeoutError') return;
  const abandoned = timedOut(runtime);
  abandoned.set(fingerprint, Date.now());
  for (const [key, at] of abandoned) if (Date.now() - at >= TIMED_OUT_TTL_MS) abandoned.delete(key);
}

/** Identifies a request across the engine's attempts: same role, session and content. */
function fingerprintOf(
  role: Role,
  sessionID: string,
  request: Omit<PreparedRequest, 'role' | 'helperID' | 'consumed'>,
) {
  return createHash('sha256')
    .update(JSON.stringify([role, sessionID, request]))
    .digest('hex');
}

/**
 * Converts the engine's prompt to an OpenCode request. System messages become system parts, in
 * their original order. A system message that appears between other messages also moves into the
 * system parts, ahead of every message, because the hook request has one place for system text.
 * User and assistant messages keep their text parts.
 *
 * Other parts are dropped. The Observer and Reflector send text only: the preset sets
 * `observeAttachments: false`, and they run with one step and no tools, so file, reasoning,
 * tool call and tool result parts do not occur. Dropping them keeps a stray part from failing
 * the request on a provider without that capability; a warning names what was dropped.
 *
 * `providerOptions` are left out (see `HostGenerationOptions` in src/host/model-path.ts).
 *
 * A request whose messages would not end with user text is a final failure: a provider rejects
 * an empty or assistant-terminated list.
 */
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

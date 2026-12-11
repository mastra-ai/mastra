import { Agent } from '@mastra/core/agent';
import type { MastraDBMessage } from '@mastra/core/agent';
import { RequestContext } from '@mastra/core/request-context';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeHost, hostError, startRuntime } from '../../test/fixtures/model-path.js';
import type { FakeHost, FakeHostOptions, GenerateRecord } from '../../test/fixtures/model-path.js';
import type { GenerateEvent } from '../host/session-hooks.js';
import { helperKey, register as registerAgents } from './agents.js';
import type { Runtime } from './contracts.js';
import { helperState, nonces } from './model-state.js';
import {
  findHostModelError,
  HostModelError,
  register,
  requestContextFor,
  rewriteGenerate,
  roleModelFunction,
} from './model.js';

const SESSION = 'ses_observed';
const sonnet = { providerID: 'anthropic', id: 'claude-sonnet-5' };
const haiku = { providerID: 'anthropic', id: 'claude-haiku-5-5' };
const OBSERVATIONS = '<observations>\n* 🔴 User is migrating the billing database without downtime\n</observations>';
const API_CALL_ERROR_MARKER = Symbol.for('vercel.ai.error.AI_APICallError');

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const close of closers.splice(0)) await close();
});

/**
 * A host whose observed session runs on Sonnet, with Haiku configured for both roles, and the
 * plugin's real runtime with the agents and model modules registered.
 */
async function setup(options: Partial<FakeHostOptions> = {}) {
  const fake = fakeHost({
    models: [sonnet, haiku],
    agents: { observer: { model: haiku }, reflector: { model: haiku } },
    sessions: [{ id: SESSION, model: sonnet }],
    ...options,
  });
  const { runtime, close } = await startRuntime(fake.ctx);
  closers.push(close);
  await registerAgents(fake.ctx, runtime);
  await register(fake.ctx, runtime);
  return Object.assign(fake, { runtime }) as FakeHost & { runtime: Runtime };
}

/** Calls the shim the way the Observer does: a Mastra agent, one step, one streamed reply. */
async function observerCall(
  runtime: Runtime,
  options: {
    requestContext?: RequestContext;
    abortSignal?: AbortSignal;
    messages?: Parameters<Agent['stream']>[0];
  } = {},
) {
  const agent = new Agent({
    id: 'observer-test',
    name: 'Observer',
    instructions: 'You are the Observer. Write observations.',
    model: roleModelFunction('observer', runtime),
    // As the Observer's agent is built: retries belong to the engine (observer-runner.ts:191-197).
    maxRetries: 0,
    errorProcessorDefaults: false,
  });
  const stream = await agent.stream(
    options.messages ?? [{ role: 'user', content: 'Messages to observe: the user wants a migration.' }],
    {
      maxSteps: 1,
      requestContext: options.requestContext ?? requestContextFor(SESSION),
      ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
    },
  );
  return stream.getFullOutput();
}

/** The error a call ended with, whether the agent threw it or reported it on the output. */
async function failureOf(call: Promise<{ error?: unknown }>): Promise<unknown> {
  return call.then(
    output => output.error,
    (thrown: unknown) => thrown,
  );
}

/** A reply that waits until the call is aborted, like a slow provider. */
function hangUntilAborted(_record: GenerateRecord, signal: AbortSignal | undefined) {
  return new Promise<never>((_, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

/** The shim's error somewhere in a wrapper chain, checked to be this module's class too. */
function findHostError(error: unknown): HostModelError | undefined {
  const found = findHostModelError(error);
  if (found !== undefined) expect(found).toBeInstanceOf(HostModelError);
  return found;
}

/** Polls until `ready` holds; a stuck call fails the test through its timeout. */
async function waitFor(ready: () => boolean): Promise<void> {
  while (!ready()) await new Promise(resolve => setTimeout(resolve, 5));
}

describe('Observer calls through an OpenCode helper session', () => {
  it('sends the Observer prompt on the helper session with the configured model and returns the reply', async () => {
    const fake = await setup({
      reply: () => ({
        text: OBSERVATIONS,
        tokens: { input: 900, output: 40, reasoning: 10, cache: { read: 100, write: 0 } },
      }),
    });

    const output = await observerCall(fake.runtime);

    expect(output.text).toBe(OBSERVATIONS);
    expect(output.finishReason).toBe('stop');
    expect(output.usage).toMatchObject({
      inputTokens: 1000,
      outputTokens: 50,
      reasoningTokens: 10,
      cachedInputTokens: 100,
    });

    const [call] = fake.generates;
    expect(fake.sessions.get(call!.sessionID)).toMatchObject({ parentID: SESSION, agent: 'observer', model: haiku });
    // The generate hook replaced OpenCode's request with what the engine sent.
    expect(call!.event.system).toEqual([{ type: 'text', text: 'You are the Observer. Write observations.' }]);
    expect(call!.event.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Messages to observe: the user wants a migration.' }] },
    ]);
    expect(call!.event.tools).toEqual({});
    expect(fake.runtime.status.get(SESSION).models.observer).toBe('anthropic/claude-haiku-5-5');
    expect(nonces(fake.runtime).size).toBe(0);
  });

  it('keeps system messages in their order, ahead of the conversation', async () => {
    const fake = await setup({ reply: () => ({ text: OBSERVATIONS }) });

    await observerCall(fake.runtime, {
      messages: [
        { role: 'user', content: 'First part.' },
        { role: 'system', content: 'A late instruction.' },
        { role: 'user', content: 'Second part.' },
      ],
    });

    const [call] = fake.generates;
    expect(call!.event.system.map(part => part.text)).toEqual([
      'You are the Observer. Write observations.',
      'A late instruction.',
    ]);
    expect(call!.event.messages.map(message => message.role)).toEqual(['user', 'user']);
  });

  it('fails without calling the model when no user text is left to send', async () => {
    const fake = await setup();

    const error = await failureOf(
      observerCall(fake.runtime, { messages: [{ role: 'assistant', content: 'Only me.' }] }),
    );

    expect(findHostError(error)?.message).toContain('no user text');
    expect(fake.generates).toHaveLength(0);
  });

  it('leaves generate requests from other plugins untouched', async () => {
    const fake = await setup();
    const helper = (await fake.ctx.session.create({ parentID: SESSION })).id;

    await fake.ctx.session.generate({ sessionID: helper, prompt: 'Summarise this session' });

    const [call] = fake.generates;
    expect(call!.event.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Summarise this session' }] },
    ]);
    expect(Object.keys(call!.event.tools)).toEqual(['read']);
  });

  it('still finds its request when another plugin added text to the prompt first', async () => {
    const fake = await setup();
    const nonce = 'mastra-om:nonce:0f8fad5b-d9cb-469f-a165-70867728950e';
    const prepared = {
      role: 'observer' as const,
      helperID: 'ses_helper',
      system: [],
      messages: [],
      options: { temperature: 0 },
      consumed: false,
    };
    nonces(fake.runtime).set(nonce, prepared);
    /** A request whose prompt holds `text` on helper `sessionID`. */
    const event = (text: string, sessionID = 'ses_helper') =>
      ({
        sessionID,
        system: [{ type: 'text', text: 'host system' }],
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Reminder from another plugin.' },
              { type: 'text', text },
            ],
          },
        ],
        options: {},
        tools: { read: { description: 'Read a file', input: { type: 'object' } } },
      }) as unknown as GenerateEvent;

    // Issued for another helper, or a well-formed nonce nobody issued: left alone.
    expect(rewriteGenerate(fake.runtime, event(nonce, 'ses_other'))).toBe(false);
    const unknown = event('mastra-om:nonce:11111111-2222-4333-8444-555555555555');
    expect(rewriteGenerate(fake.runtime, unknown)).toBe(false);
    expect(unknown.tools).toHaveProperty('read');
    expect(prepared.consumed).toBe(false);

    const ours = event(nonce);
    expect(rewriteGenerate(fake.runtime, ours)).toBe(true);
    expect(ours).toMatchObject({ system: [], messages: [], options: { temperature: 0 }, tools: {} });
    expect(prepared.consumed).toBe(true);
  });

  it('discards the reply when the plugin did not get to prepare the request', async () => {
    const fake = await setup({ reply: () => ({ text: 'An answer to a bare nonce.' }) });
    fake.runHooks = false;

    const error = await failureOf(observerCall(fake.runtime));

    expect(fake.generates).toHaveLength(1);
    expect(findHostError(error)?.message).toBe(
      'Another plugin changed the observer request before it reached the model, so the reply was discarded. Check plugins that use the generate hook.',
    );
    expect(nonces(fake.runtime).size).toBe(0);
  });

  it('reports a provider failure as final, with the host error kept only for logs', async () => {
    const overloaded = hostError({ tag: 'ProviderInternal', message: 'Overloaded\nretry later', status: 529 });
    const fake = await setup({ reply: () => overloaded });

    const error = findHostError(await failureOf(observerCall(fake.runtime)));

    expect(error?.message).toBe('The observer model call failed: Overloaded');
    expect(error?.hostError).toBe(overloaded);
    expect(Object.prototype.hasOwnProperty.call(error, API_CALL_ERROR_MARKER)).toBe(true);
    // Nothing the engine would read as retryable: no cause, no retry flag, no 5xx status.
    expect(error?.cause).toBeUndefined();
    expect(error).not.toHaveProperty('isRetryable');
    expect(error?.statusCode).toBeUndefined();
    expect(nonces(fake.runtime).size).toBe(0);
  });

  it('keeps a status the engine does not retry, and says so plainly when the network failed', async () => {
    const fake = await setup({
      reply: () => hostError({ tag: 'Transport', message: 'fetch failed: socket hang up', code: 'ECONNRESET' }),
    });
    const network = findHostError(await failureOf(observerCall(fake.runtime)));
    expect(network?.message).toBe(
      "The observer model call failed because the provider could not be reached or the connection dropped. Check your network and the provider's status.",
    );
    // The host's own words stay available for logs.
    expect(network?.hostDetail).toBe('fetch failed: socket hang up');

    const denied = await setup({ reply: () => hostError({ tag: 'Authentication', message: 'Bad key', status: 401 }) });
    expect(findHostError(await failureOf(observerCall(denied.runtime)))?.statusCode).toBe(401);
  });

  it('stops a call in flight when the turn is aborted, without leaving the request behind', async () => {
    const fake = await setup({ reply: hangUntilAborted });
    const controller = new AbortController();

    const running = observerCall(fake.runtime, { abortSignal: controller.signal });
    await waitFor(() => fake.generates.length === 1);
    controller.abort();
    const output = await running;

    // A Mastra agent reports an abort as a finish reason, not an error; the engine sees its own
    // signal aborted and rethrows the abort (covered below through the engine).
    expect(output.finishReason).toBe('aborted');
    expect(output.error).toBeUndefined();
    await waitFor(() => nonces(fake.runtime).size === 0);
  });

  it('does not run a request again after the engine abandoned it on its idle timeout', async () => {
    const fake = await setup({ reply: hangUntilAborted });
    const model = await roleModelFunction('observer', fake.runtime)({ requestContext: requestContextFor(SESSION) });
    /** The same request each time, as the engine's retry sends it. */
    const options = (abortSignal: AbortSignal) => ({
      prompt: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'Observe this.' }] }],
      abortSignal,
    });

    const first = new AbortController();
    const { stream } = await model.doStream(options(first.signal));
    const parts = (async () => {
      const seen: Array<{ type: string }> = [];
      for await (const part of stream) seen.push(part);
      return seen;
    })();
    await waitFor(() => fake.generates.length === 1);
    // The engine aborts with its own timeout error (retry.ts:64-71,323-330).
    first.abort(
      Object.assign(new Error('observer call produced no output for 300000ms'), { name: 'OmModelCallTimeoutError' }),
    );
    expect((await parts).at(-1)).toMatchObject({ type: 'error' });

    await expect(model.doStream(options(new AbortController().signal))).rejects.toThrow(
      'The observer model did not reply in time, so this call was skipped. If it keeps happening, set a faster model under agents.observer.model.',
    );
    expect(fake.generates).toHaveLength(1);
  });
});

describe('how the engine treats an Observer or Reflector call', () => {
  /** A user message to observe, given to `observe` directly. */
  const message = (n = 1): MastraDBMessage => ({
    id: `msg_user_${n}`,
    role: 'user',
    threadId: SESSION,
    createdAt: new Date(Date.now() + n),
    content: { format: 2, parts: [{ type: 'text', text: `Plan the billing database migration, part ${n}.` }] },
  });

  /** Runs one forced observation through the engine the runtime built for the session. */
  function observe(
    runtime: Runtime,
    options: { requestContext?: RequestContext; abortSignal?: AbortSignal; n?: number } = {},
  ) {
    return runtime.engine(SESSION).observe({
      threadId: SESSION,
      messages: [message(options.n)],
      force: true,
      requestContext: options.requestContext ?? requestContextFor(SESSION),
      ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
    });
  }

  it('records observations from a successful call', async () => {
    const fake = await setup({ reply: () => ({ text: OBSERVATIONS }) });
    const result = await observe(fake.runtime);
    expect(result.observed).toBe(true);
    expect(result.record.activeObservations).toContain('billing database');
  });

  it.each([
    ['a rate limit', () => hostError({ tag: 'RateLimit', message: 'Too many requests', status: 429 })],
    [
      'an overloaded provider',
      () => hostError({ tag: 'ProviderInternal', message: 'Service unavailable', status: 503 }),
    ],
    ['a network failure', () => hostError({ tag: 'Transport', message: 'fetch failed', code: 'ECONNREFUSED' })],
    ['missing credentials', () => hostError({ tag: 'Authentication', message: 'Invalid API key', status: 401 })],
  ])('makes one call on %s, which OpenCode already retried, and lets the turn continue', async (_label, failure) => {
    const fake = await setup({ reply: failure });
    const result = await observe(fake.runtime);
    expect(fake.generates).toHaveLength(1);
    expect(result.observed).toBe(false);
  });

  it('lets the turn continue when no model is available for the Observer', async () => {
    const fake = await setup({ models: [], agents: {}, sessions: [{ id: SESSION }] });
    const result = await observe(fake.runtime);
    expect(fake.generates).toHaveLength(0);
    expect(result.observed).toBe(false);
  });

  it('lets the turn continue when the caller forgot the session id', async () => {
    const fake = await setup();
    const result = await observe(fake.runtime, { requestContext: new RequestContext() });
    expect(fake.generates).toHaveLength(0);
    expect(result.observed).toBe(false);
  });

  it('lets the turn continue when the helper session cannot be created', async () => {
    const fake = await setup();
    fake.ctx.session.create = (async () => {
      throw hostError({ tag: 'Authentication', message: 'Agent not found: observer', status: 400 });
    }) as typeof fake.ctx.session.create;
    const result = await observe(fake.runtime);
    expect(result.observed).toBe(false);
    expect(fake.generates).toHaveLength(0);
  });

  it('stops on an abort without retrying it', async () => {
    const fake = await setup({ reply: hangUntilAborted });
    const controller = new AbortController();

    const running = observe(fake.runtime, { abortSignal: controller.signal }).then(
      () => undefined,
      (error: unknown) => error,
    );
    await waitFor(() => fake.generates.length === 1);
    controller.abort();

    const error = await running;
    expect(error).toBeDefined();
    expect(findHostError(error)).toBeUndefined();
    // The caller's own abort reason, not a model failure.
    expect(error).toBe(controller.signal.reason);
    expect(error).toMatchObject({ name: 'AbortError' });
    expect(fake.generates).toHaveLength(1);
  });

  /**
   * A reply after `ms` of fake time, or a rejection with the abort reason when the call's signal
   * fires first, as OpenCode stops the provider call. Abort reasons are recorded in `aborts`.
   */
  const slowReply =
    (ms: number, aborts: unknown[] = []) =>
    (_record: GenerateRecord, signal: AbortSignal | undefined) =>
      new Promise<{ text: string }>((resolve, reject) => {
        const timer = setTimeout(() => resolve({ text: OBSERVATIONS }), ms);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          aborts.push(signal.reason);
          reject(signal.reason);
        });
      });

  /** Advances fake time in 10 s steps until `running` settles or `limit` passes. */
  async function advanceUntilSettled<T>(running: Promise<T>, limit: number): Promise<boolean> {
    let settled = false;
    void running.then(
      () => (settled = true),
      () => (settled = true),
    );
    for (let elapsed = 0; !settled && elapsed < limit; elapsed += 10_000) {
      await vi.advanceTimersByTimeAsync(10_000);
    }
    return settled;
  }

  it('finishes a call that takes longer than the engine idle timeout, once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    // Eight minutes: past the engine's 300 s idle timeout, within the plugin's 10 minute deadline.
    const fake = await setup({ reply: slowReply(480_000) });

    const running = observe(fake.runtime);

    expect(await advanceUntilSettled(running, 1_200_000)).toBe(true);
    expect((await running).observed).toBe(true);
    expect(fake.generates).toHaveLength(1);
  }, 30_000);

  it('stops a call that never returns after 10 minutes, once, and stops the host call too', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const aborts: unknown[] = [];
    const fake = await setup({ reply: slowReply(24 * 3_600_000, aborts) });

    const running = observe(fake.runtime);

    expect(await advanceUntilSettled(running, 1_800_000)).toBe(true);
    expect((await running).observed).toBe(false);
    expect(fake.generates).toHaveLength(1);
    expect(aborts).toEqual([expect.objectContaining({ name: 'TimeoutError' })]);
  }, 30_000);

  it('reports a caller abort before the deadline as an abort', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const fake = await setup({ reply: slowReply(24 * 3_600_000) });
    const controller = new AbortController();

    const running = observe(fake.runtime, { abortSignal: controller.signal }).then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(300_000);
    controller.abort();

    const error = await running;
    expect(error).toBe(controller.signal.reason);
    expect(findHostError(error)).toBeUndefined();
    expect(fake.generates).toHaveLength(1);
  }, 30_000);

  it('skips the call without advice to retry when the observed session was deleted', async () => {
    const fake = await setup({ reply: () => ({ text: OBSERVATIONS }) });
    fake.emit({ type: 'session.deleted', data: { sessionID: SESSION } });
    await waitFor(() => helperState(fake.runtime).deleted.has(SESSION));

    const error = findHostError(await failureOf(observerCall(fake.runtime)));

    expect(error?.message).toBe('The observer was skipped because session ses_observed was deleted.');
    expect(fake.generates).toHaveLength(0);
  });

  it('keeps the helper across a memory clear, and drops it when the session is deleted', async () => {
    const fake = await setup({ reply: () => ({ text: OBSERVATIONS }) });
    expect((await observe(fake.runtime)).observed).toBe(true);

    await fake.runtime.clearSession(SESSION);
    expect((await observe(fake.runtime, { n: 2 })).observed).toBe(true);

    expect(fake.created).toHaveLength(1);
    expect(fake.generates.map(call => call.sessionID)).toEqual([fake.created[0]!.id, fake.created[0]!.id]);
    expect(fake.storage.has(helperKey(SESSION, 'observer'))).toBe(true);

    fake.emit({ type: 'session.deleted', data: { sessionID: SESSION } });
    await waitFor(() => !fake.storage.has(helperKey(SESSION, 'observer')));
    expect([...helperState(fake.runtime).entries.keys()]).toEqual([]);
    expect([...helperState(fake.runtime).ids.keys()]).toEqual([]);
  });

  it('keeps the observations when the Reflector gets an answer to a request the plugin did not prepare', async () => {
    const fake = await setup({ reply: () => ({ text: OBSERVATIONS }) });
    expect((await observe(fake.runtime)).observed).toBe(true);
    const before = (await observe(fake.runtime, { n: 2 })).record.activeObservations;

    fake.runHooks = false;
    const calls = fake.generates.length;
    const engine = fake.runtime.engine(SESSION);
    const outcome = await engine.reflect(SESSION, undefined, undefined, requestContextFor(SESSION)).then(
      result => result.reflected,
      () => false,
    );

    expect(outcome).toBe(false);
    expect(fake.generates.length).toBeGreaterThan(calls);
    const record = await engine.getStorage().getObservationalMemory(SESSION, SESSION);
    expect(record?.activeObservations).toBe(before);
  });
});

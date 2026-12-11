import { Agent } from '@mastra/core/agent';
import type { MastraDBMessage } from '@mastra/core/agent';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { ObservationalMemory } from '@mastra/memory/processors';
import { describe, expect, it } from 'vitest';
import type { GenerateEvent } from '../host/session-hooks.js';
import { fakeHost, fakeRuntime } from './model-path.fixture.js';
import type { FakeHostOptions, GenerateRecord } from './model-path.fixture.js';
import { nonces } from './model-state.js';
import { HostModelError, register, requestContextFor, rewriteGenerate, roleModel, roleModelFunction } from './model.js';

const SESSION = 'ses_observed';
const sonnet = { providerID: 'anthropic', id: 'claude-sonnet-5' };
const haiku = { providerID: 'anthropic', id: 'claude-haiku-5-5' };
const OBSERVATIONS = '<observations>\n* 🔴 User is migrating the billing database without downtime\n</observations>';

/** A host whose observed session runs on Sonnet, with Haiku configured for the Observer. */
async function setup(options: Partial<FakeHostOptions> = {}) {
  const fake = fakeHost({
    models: [sonnet, haiku],
    agents: { observer: { model: haiku }, reflector: { model: haiku } },
    sessions: [{ id: SESSION, model: sonnet }],
    ...options,
  });
  const runtime = fakeRuntime(fake.ctx);
  await register(fake.ctx, runtime);
  return { ...fake, runtime };
}

/** Calls the shim the way the Observer does: a Mastra agent, one step, one streamed reply. */
async function observerCall(
  runtime: ReturnType<typeof fakeRuntime>,
  options: { requestContext?: RequestContext; abortSignal?: AbortSignal } = {},
) {
  const agent = new Agent({
    id: 'observer-test',
    name: 'Observer',
    instructions: 'You are the Observer. Write observations.',
    model: roleModelFunction('observer', runtime),
    // As the Observer's agent is built: retries belong to the engine (observer-runner.ts).
    maxRetries: 0,
    errorProcessorDefaults: false,
  });
  const stream = await agent.stream([{ role: 'user', content: 'Messages to observe: the user wants a migration.' }], {
    maxSteps: 1,
    requestContext: options.requestContext ?? requestContextFor(SESSION),
    ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
  });
  return stream.getFullOutput();
}

/** A reply that waits until the call is aborted, like a slow provider. */
function hangUntilAborted(_record: GenerateRecord, signal: AbortSignal | undefined) {
  return new Promise<never>((_, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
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
    const helper = fake.sessions.get(call!.sessionID);
    expect(helper).toMatchObject({ parentID: SESSION, agent: 'observer', model: haiku });
    // The generate hook replaced OpenCode's request with what the engine sent.
    expect(call!.event.system).toEqual([{ type: 'text', text: 'You are the Observer. Write observations.' }]);
    expect(call!.event.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Messages to observe: the user wants a migration.' }] },
    ]);
    expect(call!.event.tools).toEqual({});
    expect(fake.runtime.status.get(SESSION).models.observer).toBe('anthropic/claude-haiku-5-5');
    expect(nonces(fake.runtime).size).toBe(0);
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
    const prepared = { helperID: 'ses_helper', system: [], messages: [], options: { temperature: 0 } };
    nonces(fake.runtime).set(nonce, prepared);
    const event = {
      sessionID: 'ses_helper',
      system: [{ type: 'text', text: 'host system' }],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Reminder from another plugin.' },
            { type: 'text', text: nonce },
          ],
        },
      ],
      options: {},
      tools: { read: { description: 'Read a file', input: { type: 'object' } } },
    } as unknown as GenerateEvent;

    expect(rewriteGenerate(fake.runtime, event)).toBe(true);
    expect(event).toMatchObject({ system: [], messages: [], options: { temperature: 0 }, tools: {} });
    // Issued for another helper: left alone.
    expect(rewriteGenerate(fake.runtime, { ...event, sessionID: 'ses_other' } as GenerateEvent)).toBe(false);
  });

  it('keeps the HTTP status of a provider failure and drops the request', async () => {
    const overloaded = Object.assign(new Error('Overloaded'), { status: 529 });
    const fake = await setup({ reply: () => overloaded });

    const error = await observerCall(fake.runtime).then(
      output => output.error,
      (thrown: unknown) => thrown,
    );

    expect(findHostError(error)).toMatchObject({ statusCode: 529, isRetryable: true });
    expect(nonces(fake.runtime).size).toBe(0);
  });

  it('stops a call in flight when the turn is aborted, without leaving the request behind', async () => {
    const fake = await setup({ reply: hangUntilAborted });
    const controller = new AbortController();

    const running = observerCall(fake.runtime, { abortSignal: controller.signal }).then(
      output => output.error,
      (thrown: unknown) => thrown,
    );
    await waitFor(() => fake.generates.length === 1);
    controller.abort();
    const error = await running;

    expect(findHostError(error)).toBeUndefined();
    expect(nonces(fake.runtime).size).toBe(0);
  });
});

describe('how the engine treats a failed Observer call', () => {
  /** Runs one forced observation of a user message through a real engine. */
  async function observe(
    fake: Awaited<ReturnType<typeof setup>>,
    options: { requestContext?: RequestContext; abortSignal?: AbortSignal } = {},
  ) {
    const memory = await new InMemoryStore().getStore('memory');
    const om = new ObservationalMemory({
      storage: memory!,
      scope: 'thread',
      observation: {
        model: roleModel('observer', fake.runtime),
        messageTokens: 1_000,
        bufferTokens: false,
        failurePolicy: 'continue',
        maxRetries: 1,
      },
      reflection: { model: roleModel('reflector', fake.runtime), observationTokens: 100_000 },
    });
    const message: MastraDBMessage = {
      id: 'msg_user_1',
      role: 'user',
      threadId: SESSION,
      createdAt: new Date(),
      content: {
        format: 2,
        parts: [{ type: 'text', text: 'Plan the billing database migration with zero downtime.' }],
      },
    };
    return om.observe({
      threadId: SESSION,
      messages: [message],
      force: true,
      requestContext: options.requestContext ?? requestContextFor(SESSION),
      ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
    });
  }

  it('records observations from a successful call', async () => {
    const fake = await setup({ reply: () => ({ text: OBSERVATIONS }) });
    const result = await observe(fake);
    expect(result.observed).toBe(true);
    expect(result.record.activeObservations).toContain('billing database');
  });

  it.each([
    ['an overloaded provider (HTTP 529)', Object.assign(new Error('Overloaded'), { status: 529 })],
    ['a rate limit (HTTP 429)', Object.assign(new Error('Too many requests'), { status: 429 })],
    ['a dropped connection', new TypeError('fetch failed')],
  ])('retries %s, then lets the turn continue without observing', async (_label, failure) => {
    const fake = await setup({ reply: () => failure });
    const result = await observe(fake);
    expect(fake.generates).toHaveLength(2);
    expect(result.observed).toBe(false);
  });

  it('does not retry missing credentials, and lets the turn continue', async () => {
    const fake = await setup({ reply: () => Object.assign(new Error('Invalid API key'), { status: 401 }) });
    const result = await observe(fake);
    expect(fake.generates).toHaveLength(1);
    expect(result.observed).toBe(false);
  });

  it('lets the turn continue when no model is available for the Observer', async () => {
    const fake = await setup({ models: [], agents: {}, sessions: [{ id: SESSION }] });
    const result = await observe(fake);
    expect(fake.generates).toHaveLength(0);
    expect(result.observed).toBe(false);
  });

  it('lets the turn continue when the caller forgot the session id', async () => {
    const fake = await setup();
    const result = await observe(fake, { requestContext: new RequestContext() });
    expect(fake.generates).toHaveLength(0);
    expect(result.observed).toBe(false);
  });

  it('lets the turn continue when the helper session cannot be created', async () => {
    const fake = await setup();
    fake.ctx.session.create = (async () => {
      throw Object.assign(new Error('Agent not found: observer'), { status: 400 });
    }) as typeof fake.ctx.session.create;
    const result = await observe(fake);
    expect(result.observed).toBe(false);
  });

  it('stops on an abort without retrying it', async () => {
    const fake = await setup({ reply: hangUntilAborted });
    const controller = new AbortController();

    const running = observe(fake, { abortSignal: controller.signal });
    await waitFor(() => fake.generates.length === 1);
    controller.abort();

    await expect(running).rejects.toThrow();
    expect(fake.generates).toHaveLength(1);
  });
});

/** The shim's error somewhere in a wrapper chain. */
function findHostError(error: unknown): HostModelError | undefined {
  const seen = new Set<unknown>();
  let current = error;
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    if (current instanceof HostModelError) return current;
    seen.add(current);
    const record = current as { cause?: unknown; error?: unknown };
    current = record.cause ?? record.error;
  }
  return undefined;
}

/** Polls until `ready` holds; a stuck call fails the test through its timeout. */
async function waitFor(ready: () => boolean): Promise<void> {
  while (!ready()) await new Promise(resolve => setTimeout(resolve, 5));
}

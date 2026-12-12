import type { MastraDBMessage } from '@mastra/core/agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeHost, hostError, startRuntime } from '../../test/fixtures/model-path.js';
import type { FakeHost, FakeHostOptions, GenerateRecord } from '../../test/fixtures/model-path.js';
import { register as registerAgents } from './agents.js';
import type { Runtime } from './contracts.js';
import { nonces } from './model-state.js';
import { findHostModelError, register, requestContextFor } from './model.js';

const SESSION = 'ses_observed';
const sonnet = { providerID: 'anthropic', id: 'claude-sonnet-5' };
const haiku = { providerID: 'anthropic', id: 'claude-haiku-5-5' };
const OBSERVATIONS = '<observations>\n* 🔴 User is migrating the billing database without downtime\n</observations>';

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const close of closers.splice(0)) await close();
});

// Haiku is configured for both roles; the runtime and the engine are the plugin's real ones.
async function setup(reply: FakeHostOptions['reply']) {
  const fake = fakeHost({
    models: [sonnet, haiku],
    agents: { 'mastra-observer': { model: haiku }, 'mastra-reflector': { model: haiku } },
    sessions: [{ id: SESSION, model: sonnet }],
    reply,
  });
  const { runtime, close } = await startRuntime(fake.ctx);
  closers.push(close);
  await registerAgents(fake.ctx, runtime);
  await register(fake.ctx, runtime);
  return Object.assign(fake, { runtime }) as FakeHost & { runtime: Runtime };
}

const message: MastraDBMessage = {
  id: 'msg_user_1',
  role: 'user',
  threadId: SESSION,
  createdAt: new Date(),
  content: { format: 2, parts: [{ type: 'text', text: 'Plan the billing database migration.' }] },
};

function observe(runtime: Runtime, abortSignal?: AbortSignal) {
  return runtime.engine(SESSION).observe({
    threadId: SESSION,
    messages: [message],
    force: true,
    requestContext: requestContextFor(SESSION),
    ...(abortSignal ? { abortSignal } : {}),
  });
}

// A reply after `ms` of fake time, or a rejection when the call's signal aborts first.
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

async function advanceUntilSettled<T>(running: Promise<T>, limit: number): Promise<boolean> {
  let settled = false;
  void running.then(
    () => (settled = true),
    () => (settled = true),
  );
  for (let elapsed = 0; !settled && elapsed < limit; elapsed += 10_000) await vi.advanceTimersByTimeAsync(10_000);
  return settled;
}

describe('Observer calls through an OpenCode helper session', () => {
  it('sends the engine prompt on the helper session with the configured model and records the reply', async () => {
    const fake = await setup(() => ({
      text: OBSERVATIONS,
      tokens: { input: 900, output: 40, reasoning: 10, cache: { read: 100, write: 0 } },
    }));

    const result = await observe(fake.runtime);

    expect(result.observed).toBe(true);
    expect(result.record.activeObservations).toContain('billing database');
    const [call] = fake.generates;
    expect(fake.sessions.get(call!.sessionID)).toMatchObject({
      parentID: SESSION,
      agent: 'mastra-observer',
      model: haiku,
    });
    // The generate hook replaced OpenCode's request with the engine's.
    expect(call!.event.tools).toEqual({});
    expect(call!.event.system.map(part => part.text).join('')).not.toContain('OpenCode environment');
    expect(JSON.stringify(call!.event.messages)).toContain('Plan the billing database migration.');
    expect(nonces(fake.runtime).size).toBe(0);
  });

  it('keeps a call slower than the engine idle timeout alive, and finishes it once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    // Eight minutes: past the engine's 300 s idle timeout, within the 10 minute deadline.
    const fake = await setup(slowReply(480_000));

    const running = observe(fake.runtime);

    expect(await advanceUntilSettled(running, 1_200_000)).toBe(true);
    expect((await running).observed).toBe(true);
    expect(fake.generates).toHaveLength(1);
  }, 30_000);

  it('stops a call that never returns after 10 minutes, once, and stops the host call too', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const aborts: unknown[] = [];
    const fake = await setup(slowReply(24 * 3_600_000, aborts));

    const running = observe(fake.runtime);

    expect(await advanceUntilSettled(running, 1_800_000)).toBe(true);
    expect((await running).observed).toBe(false);
    expect(fake.generates).toHaveLength(1);
    expect(aborts).toEqual([expect.objectContaining({ name: 'TimeoutError' })]);
  }, 30_000);

  // OpenCode already retried a failed `generate`, so every failure makes exactly one call.
  it.each([
    ['a final provider error', () => hostError({ tag: 'Authentication', message: 'Invalid API key', status: 401 })],
    ['a transient one', () => hostError({ tag: 'RateLimit', message: 'Too many requests', status: 429 })],
  ])('makes one call on %s and lets the turn continue', async (_label, failure) => {
    const fake = await setup(failure);
    expect((await observe(fake.runtime)).observed).toBe(false);
    expect(fake.generates).toHaveLength(1);
  });

  it('reports a caller abort as the abort, without a retry', async () => {
    const fake = await setup(slowReply(24 * 3_600_000));
    const controller = new AbortController();

    const running = observe(fake.runtime, controller.signal).then(
      () => undefined,
      (error: unknown) => error,
    );
    while (fake.generates.length === 0) await new Promise(resolve => setTimeout(resolve, 5));
    controller.abort();

    const error = await running;
    expect(error).toBe(controller.signal.reason);
    expect(findHostModelError(error)).toBeUndefined();
    expect(fake.generates).toHaveLength(1);
    expect(nonces(fake.runtime).size).toBe(0);
  });
});

import type { DataOmObservationFailedPart, DataOmObservationStartPart } from '@mastra/memory/processors';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { MastraOm } from '../../src/rpc.js';
import type { RpcActivity, RpcStatus } from '../../src/rpc.js';
import type { Runtime, StatusStore } from '../../src/server/contracts.js';
import { requestedThresholds } from '../../src/server/settings.js';
import { sharedRuntime, startHarness, until } from './harness.js';
import type { Harness } from './harness.js';

// The TUI's view of the plugin: every call goes through the host's RPC route with the SDK client,
// as `client.rpc(MastraOm)` does in the TUI, against the built plugin.

/** The rejection of an RPC call, as the client hands it out. */
function failure(error: unknown): { type?: unknown; message?: unknown; data?: unknown } {
  if (typeof error !== 'object' || error === null) return {};
  return error as { type?: unknown; message?: unknown; data?: unknown };
}

/** The plugin's process-wide runtime, as the built plugin keeps it on `globalThis`. */
function pluginRuntime(): Runtime {
  const runtime = sharedRuntime()?.runtime as unknown as Runtime | undefined;
  if (runtime === undefined) throw new Error('The plugin runtime is not loaded');
  return runtime;
}

/** The status store of the plugin's runtime, which the engine writes to. */
function statusStore(): StatusStore {
  return pluginRuntime().status;
}

describe('memory RPC of a running plugin', () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await startHarness();
  });

  afterAll(async () => {
    await harness?.close();
  });

  /** The RPC client bound to a location whose plugins have loaded. */
  async function client(name: string) {
    await harness.plugin(name, 'mastra-om');
    const location = harness.location(name);
    const rpc = harness.sdk.rpc(MastraOm);
    return {
      call: <Name extends keyof typeof MastraOm.methods & string>(
        method: Name,
        input: Parameters<(typeof rpc)[Name]>[0],
      ) => (rpc[method] as (input: unknown, options: unknown) => Promise<unknown>)(input, { location }),
    };
  }

  test('a fresh session reports memory as not yet managed, with the thresholds it would use', async () => {
    const session = await harness.session('rpc-status');
    const { call } = await client('rpc-status');

    const answer = (await call('status.get', { sessionID: session.id })) as { status: RpcStatus; activity: unknown[] };

    expect(answer).toEqual({
      status: {
        sessionID: session.id,
        managed: false,
        phase: 'idle',
        pendingTokens: 0,
        messageThreshold: 60_000,
        observationTokens: 0,
        observationThreshold: 40_000,
        bufferedChunks: 0,
        models: { observer: '', reflector: '' },
      },
      activity: [],
    });
  });

  test('a threshold saved from one location is what another location reads', async () => {
    await harness.session('rpc-settings-a');
    await harness.session('rpc-settings-b');
    const a = await client('rpc-settings-a');
    const b = await client('rpc-settings-b');

    await expect(a.call('settings.get', {})).resolves.toEqual({
      values: { messageTokens: 60_000, observationTokens: 40_000 },
      defaults: { messageTokens: 60_000, observationTokens: 40_000 },
    });
    await expect(a.call('settings.set', { messageTokens: 80_000 })).resolves.toEqual({
      values: { messageTokens: 80_000, observationTokens: 40_000 },
      defaults: { messageTokens: 60_000, observationTokens: 40_000 },
    });
    await expect(b.call('settings.get', {})).resolves.toMatchObject({ values: { messageTokens: 80_000 } });

    // Out of range values never reach the plugin: the host checks the contract's schema.
    await expect(a.call('settings.set', { messageTokens: 10 })).rejects.toSatisfy(
      (error) => failure(error).type === 'rpc.invalid_input',
    );

    // Back to the default, which removes the override for every location.
    await a.call('settings.set', { messageTokens: 60_000 });
    await expect(b.call('settings.get', {})).resolves.toMatchObject({ values: { messageTokens: 60_000 } });
  });

  test('a status change of the engine reaches the TUI as an event, with its activity', async () => {
    const session = await harness.session('rpc-events');
    await client('rpc-events');
    const seen = harness.events.length;

    const store = statusStore();
    store.set(session.id, { pendingTokens: 12_345, phase: 'observing' });
    store.activity(session.id, { at: 1, kind: 'observation', text: 'Observed 12.3k -> 1.2k tokens in 2.0s' });

    const changed = await until(
      () =>
        harness.events
          .slice(seen)
          .find(
            (event) =>
              (event.type as string) === 'rpc.mastra-om.status.changed' &&
              (event.data as { status: RpcStatus }).status.sessionID === session.id,
          ),
      (event) => event !== undefined,
    );
    expect((changed!.data as { status: RpcStatus }).status).toMatchObject({ pendingTokens: 12_345, phase: 'observing' });

    const activity = await until(
      () =>
        harness.events
          .slice(seen)
          .find(
            (event) =>
              (event.type as string) === 'rpc.mastra-om.activity' &&
              (event.data as { sessionID: string }).sessionID === session.id,
          ),
      (event) => event !== undefined,
    );
    expect(activity!.data).toEqual({
      sessionID: session.id,
      at: 1,
      kind: 'observation',
      text: 'Observed 12.3k -> 1.2k tokens in 2.0s',
    });
  });

  test('a threshold saved in the dialog gives the session an engine with that threshold on its next model call', async () => {
    const session = await harness.session('rpc-engine');
    const { call } = await client('rpc-engine');
    const runtime = pluginRuntime();
    const storage = runtime.ctxFor(session.id)!.storage;

    await call('settings.set', { messageTokens: 80_000 });
    try {
      // What the turn driver does before each model call, after its context-window guard.
      runtime.session(session.id).thresholds = await requestedThresholds(runtime, storage);
      expect(runtime.engine(session.id).config.observation.messageTokens).toBe(80_000);
      expect(runtime.engine(session.id).config.reflection.observationTokens).toBe(40_000);
    } finally {
      await call('settings.set', { messageTokens: 60_000 });
    }
  });

  test('progress the engine writes reaches status.get over the host, failures with the agent to fix', async () => {
    const session = await harness.session('rpc-parts');
    const { call } = await client('rpc-parts');
    const runtime = pluginRuntime();
    const om = runtime.engine(session.id);
    const writer = runtime.status.writer(session.id);

    // A status part from the session's real engine, as the turn driver has it emitted after a step.
    await om.emitProgress({
      record: await om.getOrCreateRecord(session.id),
      pendingTokens: 1_234,
      threshold: 60_000,
      effectiveObservationTokensThreshold: 40_000,
      currentObservationTokens: 0,
      writer,
      stepNumber: 1,
      threadId: session.id,
    });
    // A blocking observation whose Observer call fails, in the engine's own part shapes.
    const start: DataOmObservationStartPart = {
      type: 'data-om-observation-start',
      data: {
        cycleId: 'c1',
        operationType: 'observation',
        startedAt: new Date().toISOString(),
        tokensToObserve: 61_000,
        recordId: 'r1',
        threadId: session.id,
        threadIds: [session.id],
        config: { messageTokens: 60_000, observationTokens: 40_000, scope: 'thread' },
      },
    };
    const failed: DataOmObservationFailedPart = {
      type: 'data-om-observation-failed',
      data: {
        cycleId: 'c1',
        operationType: 'observation',
        failedAt: new Date().toISOString(),
        durationMs: 800,
        tokensAttempted: 61_000,
        error: 'model not found: contract/missing\n{ "status": 404 }',
        recordId: 'r1',
        threadId: session.id,
      },
    };
    await writer.custom(start);
    await writer.custom(failed);

    const answer = (await call('status.get', { sessionID: session.id })) as {
      status: RpcStatus;
      activity: RpcActivity[];
    };
    expect(answer.status).toMatchObject({
      phase: 'idle',
      pendingTokens: 1_234,
      messageThreshold: 60_000,
      observationThreshold: 40_000,
      lastError: { message: 'model not found: contract/missing' },
    });
    expect(answer.activity).toEqual([
      {
        at: expect.any(Number),
        kind: 'failure',
        role: 'observer',
        text: 'Observation failed (61k tokens): model not found: contract/missing',
      },
    ]);
  });

  test('clearing a session empties its memory and resets the footer', async () => {
    const session = await harness.session('rpc-clear');
    const { call } = await client('rpc-clear');
    statusStore().set(session.id, { observationTokens: 9_000, pendingTokens: 4_000, bufferedChunks: 2 });
    statusStore().activity(session.id, { at: 1, kind: 'observation', text: 'Observed 3k -> 0.4k tokens in 1.0s' });

    await expect(call('clear', { sessionID: session.id })).resolves.toEqual({});

    const answer = (await call('status.get', { sessionID: session.id })) as { status: RpcStatus; activity: unknown[] };
    expect(answer.status).toMatchObject({ observationTokens: 0, pendingTokens: 0, bufferedChunks: 0 });
    expect(answer.activity).toEqual([]);
    await expect(call('observations.get', { sessionID: session.id })).resolves.toEqual({
      sessionID: session.id,
      observationTokens: 0,
      generation: 0,
    });
  });

  test('attach answers with the typed unavailable error until backlog attach exists', async () => {
    const session = await harness.session('rpc-attach');
    const { call } = await client('rpc-attach');

    const error = await call('attach', { sessionID: session.id }).then(
      () => undefined,
      (rejection: unknown) => rejection,
    );

    expect(failure(error)).toMatchObject({
      type: 'unavailable',
      message: expect.stringContaining('Memory cannot attach to this session'),
      data: { reason: expect.any(String) },
    });
  });
});

describe('memory RPC with invalid plugin options', () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await startHarness({ options: { observation: { messageTokens: 10 } } });
  });

  afterAll(async () => {
    await harness?.close();
  });

  test('the TUI learns that memory is off and which option is wrong', async () => {
    const session = await harness.session('rpc-inert');
    await harness.plugin('rpc-inert', 'mastra-om');
    const location = harness.location('rpc-inert');
    const rpc = harness.sdk.rpc(MastraOm);

    const answer = await rpc['status.get']({ sessionID: session.id }, { location });
    expect(answer.status).toMatchObject({ sessionID: session.id, managed: false, reason: 'invalid-options' });
    expect(answer.status.lastError?.message).toContain('messageTokens');

    const attach = await rpc.attach({ sessionID: session.id }, { location }).then(
      () => undefined,
      (rejection: unknown) => rejection,
    );
    expect(failure(attach)).toMatchObject({ type: 'unavailable', data: { reason: expect.stringContaining('messageTokens') } });

    // Changes are refused with the reason the dialog shows, so it cannot suggest they apply.
    const refusal = {
      type: 'unavailable',
      message: expect.stringContaining('messageTokens'),
      data: { reason: answer.status.lastError?.message },
    };
    await expect(rpc['settings.set']({ messageTokens: 80_000 }, { location })).rejects.toMatchObject(refusal);
    await expect(rpc.clear({ sessionID: session.id }, { location })).rejects.toMatchObject(refusal);
  });
});

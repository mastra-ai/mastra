import type { MastraDBMessage } from '@mastra/core/agent';
import { buildObserverSystemPrompt } from '@mastra/memory/processors';
import { afterEach, describe, expect, test } from 'vitest';
import type { Runtime } from '../../src/server/contracts.js';
import { requestContextFor } from '../../src/server/model.js';
import type { ProcessRuntime } from '../../src/server/runtime.js';
import { ALT_MODEL, MODEL, sharedRuntime, startHarness, until } from './harness.js';
import type { Harness, Reply } from './harness.js';

// The Observer and Reflector model path against a real in-process OpenCode host with the built
// plugin. The turn driver does not exist yet, so the tests run the engine the plugin's runtime
// built for a session, the way the turn driver will: with `requestContextFor(sessionID)`.

const ALT = `${ALT_MODEL.providerID}/${ALT_MODEL.id}`;
// The scripted models offer a `low` reasoning variant, which OpenCode's title rule, repeated by
// the plugin, picks for a configured model without a variant and for the session's model.
const ALT_LABEL = `${ALT}#low`;
const SESSION_LABEL = `${MODEL.providerID}/${MODEL.id}#low`;

/** An Observer reply naming `marker`, so a test can tell its observations apart. */
const OBSERVATIONS = (marker: string) =>
  `<observations>\n* 🔴 User is planning the ${marker} billing migration with zero downtime\n</observations>`;

let current: Harness | undefined;

// One host at a time: the plugin's runtime is process-wide, and with two hosts open it could
// serve one host's session through the other host's plugin context.
afterEach(async () => {
  await current?.close();
  current = undefined;
});

/** A host with `agents` config, closed after the test. */
async function host(agents: Record<string, unknown>): Promise<Harness> {
  current = await startHarness({ config: { agents } });
  return current;
}

/** Answers every helper request carrying `marker` with `reply`. */
function answer(harness: Harness, marker: string, reply: Reply = { text: OBSERVATIONS(marker) }): () => void {
  return harness.model.script(request =>
    request.user.some(text => text.includes(marker)) && request.tools.length === 0 ? reply : undefined,
  );
}

/** The requests that carried `marker`, as the provider received them. */
function requestsWith(harness: Harness, marker: string) {
  return harness.model.requests.filter(request => request.user.some(text => text.includes(marker)));
}

/** A user message to observe, stored nowhere: `observe` takes it as the unobserved tail. */
function userMessage(sessionID: string, marker: string, n = 1): MastraDBMessage {
  return {
    id: `msg_contract_${marker}_${n}`,
    role: 'user',
    threadId: sessionID,
    createdAt: new Date(Date.now() + n * 10),
    content: { format: 2, parts: [{ type: 'text', text: `Plan the ${marker} billing migration, part ${n}.` }] },
  };
}

/** A session in `location`, and the plugin runtime that serves it. */
async function session(harness: Harness, location: string) {
  const parent = await harness.session(location);
  await harness.plugin(location, 'mastra-om');
  // The harness types only what its own tests read; the plugin's runtime is a ProcessRuntime.
  const runtime: Runtime = sharedRuntime()!.runtime as ProcessRuntime;
  return { parent, runtime };
}

/** Forces one observation of `messages` through the engine for `sessionID`. */
function observe(runtime: Runtime, sessionID: string, messages: MastraDBMessage[]) {
  return runtime
    .engine(sessionID)
    .observe({ threadId: sessionID, messages, force: true, requestContext: requestContextFor(sessionID) });
}

/** The helper sessions OpenCode lists under `parentID`. */
async function helpers(harness: Harness, parentID: string) {
  return (await harness.sdk.sessions.list({ parentID })).data;
}

/** The helper keys the plugin keeps in its storage for `parentID`. */
async function helperKeys(runtime: Runtime, parentID: string): Promise<string[]> {
  const ctx = runtime.ctxFor(parentID)!;
  return (await ctx.storage.scan({ prefix: `helper/${parentID}/` })).entries.map(entry => entry.key);
}

describe('Observer model from agents.observer.model', () => {
  test('the Observer prompt reaches the configured model on a helper child session, which is reused', async () => {
    const harness = await host({ observer: { model: ALT } });
    const { parent, runtime } = await session(harness, 'observer-config');
    answer(harness, 'ALPHA');

    const first = await observe(runtime, parent.id, [userMessage(parent.id, 'ALPHA', 1)]);
    const second = await observe(runtime, parent.id, [userMessage(parent.id, 'ALPHA', 2)]);

    expect(first.observed).toBe(true);
    expect(second.observed).toBe(true);
    expect(second.record.activeObservations).toContain('ALPHA billing migration');

    const sent = requestsWith(harness, 'ALPHA');
    expect(sent).toHaveLength(2);
    // The start of the engine's Observer instructions, before the output format it composes.
    const observerPrompt = buildObserverSystemPrompt().slice(0, 300);
    for (const request of sent) {
      expect(request.model).toBe(ALT_MODEL.id);
      // The generate hook replaced OpenCode's request: no tools, and the engine's instructions as
      // the only system message, without OpenCode's environment and project instructions.
      expect(request.tools).toEqual([]);
      expect(request.system).toHaveLength(1);
      expect(request.system[0]!.startsWith(observerPrompt)).toBe(true);
      expect(request.system[0]).not.toContain(harness.location('observer-config').directory);
      expect(request.user.join('\n')).not.toContain('mastra-om:nonce:');
    }

    const children = await helpers(harness, parent.id);
    expect(children).toHaveLength(1);
    expect(children[0]).toMatchObject({
      parentID: parent.id,
      agent: 'observer',
      title: 'Observational Memory: observer',
    });
    expect(runtime.status.get(parent.id).models.observer).toBe(ALT_LABEL);
  });

  test('a final provider error on the helper is absorbed by the engine without a retry', async () => {
    const harness = await host({ observer: { model: ALT } });
    const { parent, runtime } = await session(harness, 'observer-failure');
    answer(harness, 'BRAVO', {
      status: 401,
      body: { error: { message: 'Invalid API key', type: 'authentication_error' } },
    });

    // `failurePolicy: 'continue'` lets the turn go on; a thrown error would mean the shim's
    // error was not recognised as a model failure.
    const result = await observe(runtime, parent.id, [userMessage(parent.id, 'BRAVO')]);

    expect(result.observed).toBe(false);
    expect(requestsWith(harness, 'BRAVO')).toHaveLength(1);
  });

  test('a helper deleted from outside is replaced on the next call', async () => {
    const harness = await host({ observer: { model: ALT } });
    const { parent, runtime } = await session(harness, 'helper-deleted');
    answer(harness, 'FOXTROT');
    expect((await observe(runtime, parent.id, [userMessage(parent.id, 'FOXTROT', 1)])).observed).toBe(true);
    const [first] = await helpers(harness, parent.id);

    await harness.sdk.sessions.remove({ sessionID: first!.id });
    await until(
      () => helperKeys(runtime, parent.id),
      keys => keys.length === 0,
    );

    expect((await observe(runtime, parent.id, [userMessage(parent.id, 'FOXTROT', 2)])).observed).toBe(true);
    const after = await helpers(harness, parent.id);
    expect(after.map(helper => helper.id)).not.toContain(first!.id);
    expect(after).toHaveLength(1);
  });
});

describe('fallbacks and helpers per role', () => {
  test("without agents.observer.model the title agent's model is used, on one helper per role", async () => {
    const harness = await host({ title: { model: ALT } });
    const { parent, runtime } = await session(harness, 'title-fallback');
    answer(harness, 'CHARLIE');

    expect((await observe(runtime, parent.id, [userMessage(parent.id, 'CHARLIE')])).observed).toBe(true);
    await runtime.engine(parent.id).reflect(parent.id, undefined, undefined, requestContextFor(parent.id));

    const sent = requestsWith(harness, 'CHARLIE');
    // One Observer call, then at least one Reflector call over the observations.
    expect(sent.length).toBeGreaterThanOrEqual(2);
    for (const request of sent) expect(request.model).toBe(ALT_MODEL.id);
    expect(runtime.status.get(parent.id).models).toEqual({ observer: ALT_LABEL, reflector: ALT_LABEL });
    const children = await helpers(harness, parent.id);
    expect(children.map(child => [child.agent, child.title]).sort()).toEqual([
      ['observer', 'Observational Memory: observer'],
      ['reflector', 'Observational Memory: reflector'],
    ]);
  });

  test("with neither configured, the session's own model is used", async () => {
    const harness = await host({});
    const { parent, runtime } = await session(harness, 'session-fallback');
    answer(harness, 'DELTA');

    expect((await observe(runtime, parent.id, [userMessage(parent.id, 'DELTA')])).observed).toBe(true);

    // The scripted models carry no family, so there is no small model to prefer.
    expect(requestsWith(harness, 'DELTA').map(request => request.model)).toEqual([MODEL.id]);
    expect(runtime.status.get(parent.id).models.observer).toBe(SESSION_LABEL);
  });
});

describe('session deletion', () => {
  test('deleting the observed session leaves no helper keys in plugin storage', async () => {
    const harness = await host({ observer: { model: ALT } });
    const { parent, runtime } = await session(harness, 'deletion');
    answer(harness, 'ECHO');
    expect((await observe(runtime, parent.id, [userMessage(parent.id, 'ECHO')])).observed).toBe(true);
    const ctx = runtime.ctxFor(parent.id)!;
    expect(await helperKeys(runtime, parent.id)).toEqual([`helper/${parent.id}/observer`]);

    await harness.sdk.sessions.remove({ sessionID: parent.id });

    // Read through the location's context: the parent is gone, so `ctxFor` may move on.
    await until(
      async () => (await ctx.storage.scan({ prefix: `helper/${parent.id}/` })).entries,
      left => left.length === 0,
    );
  });
});

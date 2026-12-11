import type { MastraDBMessage } from '@mastra/core/agent';
import type { Plugin } from '@opencode/plugin';
import { afterEach, describe, expect, test } from 'vitest';
import { requestContextFor } from '../../src/server/model.js';
import { ALT_MODEL, MODEL, sharedRuntime, startHarness, until } from './harness.js';
import type { Harness, Reply } from './harness.js';

// The Observer and Reflector model path against a real in-process OpenCode host with the built
// plugin. The turn driver does not exist yet, so the tests run the engine the plugin's runtime
// built for a session, the way the turn driver will: with `requestContextFor(sessionID)`.

const ALT = `${ALT_MODEL.providerID}/${ALT_MODEL.id}`;
const SESSION_MODEL = `${MODEL.providerID}/${MODEL.id}`;
const OBSERVATIONS = (marker: string) =>
  `<observations>\n* 🔴 User is planning the ${marker} billing migration with zero downtime\n</observations>`;

/** The part of the plugin's runtime these tests call. */
interface RuntimeLike {
  engine(sessionID: string): EngineLike;
  ctxFor(sessionID: string): Plugin.Context | undefined;
  status: { get(sessionID: string): { models: { observer: string; reflector: string } } };
}

/** The part of `ObservationalMemory` these tests call. */
interface EngineLike {
  observe(input: {
    threadId: string;
    messages: MastraDBMessage[];
    force: boolean;
    requestContext: ReturnType<typeof requestContextFor>;
  }): Promise<{ observed: boolean; record: { activeObservations?: string } }>;
  reflect(
    threadId: string,
    resourceId: string | undefined,
    prompt: string | undefined,
    requestContext: ReturnType<typeof requestContextFor>,
  ): Promise<{ reflected: boolean }>;
}

let current: Harness | undefined;

// One host at a time: the plugin's runtime is process-wide, and with two hosts open it could
// serve one host's session through the other host's plugin context.
afterEach(async () => {
  await current?.close();
  current = undefined;
});

/** A host with `agents` config, closed after the test. */
async function host(agents: Record<string, unknown>) {
  current = await startHarness({ config: { agents } });
  return current;
}

/** Answers every helper request carrying `marker`. */
function answer(harness: Harness, marker: string, reply: Reply = { text: OBSERVATIONS(marker) }) {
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

/** A managed-looking session in `location`, and the plugin runtime that serves it. */
async function session(harness: Harness, location: string) {
  const parent = await harness.session(location);
  await harness.plugin(location, 'mastra-om');
  const runtime = sharedRuntime()!.runtime as unknown as RuntimeLike;
  return { parent, runtime };
}

/** Forces one observation of `messages` through the engine for `sessionID`. */
function observe(runtime: RuntimeLike, sessionID: string, messages: MastraDBMessage[]) {
  return runtime
    .engine(sessionID)
    .observe({ threadId: sessionID, messages, force: true, requestContext: requestContextFor(sessionID) });
}

/** The helper sessions OpenCode lists under `parentID`. */
async function helpers(harness: Harness, parentID: string) {
  return (await harness.sdk.sessions.list({ parentID })).data;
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
    for (const request of sent) {
      expect(request.model).toBe(ALT_MODEL.id);
      // The generate hook replaced OpenCode's request: no tools, the engine's system prompt only.
      expect(request.tools).toEqual([]);
      expect(request.system.join('\n')).toMatch(/observ/i);
      expect(request.user.join('\n')).not.toContain('mastra-om:nonce:');
    }

    const children = await helpers(harness, parent.id);
    expect(children).toHaveLength(1);
    expect(children[0]).toMatchObject({ parentID: parent.id, agent: 'observer', title: 'Observational Memory' });
    expect(runtime.status.get(parent.id).models.observer).toBe(ALT);
  });

  test('a provider error on the helper is a model failure the engine absorbs, not retried when final', async () => {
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
});

describe('fallbacks and sharing', () => {
  test("without agents.observer.model the title agent's model is used, and both roles share one helper", async () => {
    const harness = await host({ title: { model: ALT } });
    const { parent, runtime } = await session(harness, 'title-fallback');
    answer(harness, 'CHARLIE');

    expect((await observe(runtime, parent.id, [userMessage(parent.id, 'CHARLIE')])).observed).toBe(true);
    await runtime.engine(parent.id).reflect(parent.id, undefined, undefined, requestContextFor(parent.id));

    const sent = requestsWith(harness, 'CHARLIE');
    // One Observer call, then at least one Reflector call over the observations.
    expect(sent.length).toBeGreaterThanOrEqual(2);
    for (const request of sent) expect(request.model).toBe(ALT_MODEL.id);
    expect(runtime.status.get(parent.id).models).toEqual({ observer: ALT, reflector: ALT });
    expect(await helpers(harness, parent.id)).toHaveLength(1);
  });

  test("with neither configured, the session's own model is used", async () => {
    const harness = await host({});
    const { parent, runtime } = await session(harness, 'session-fallback');
    answer(harness, 'DELTA');

    expect((await observe(runtime, parent.id, [userMessage(parent.id, 'DELTA')])).observed).toBe(true);

    // The scripted models carry no family, so there is no small model to prefer.
    expect(requestsWith(harness, 'DELTA').map(request => request.model)).toEqual([MODEL.id]);
    expect(runtime.status.get(parent.id).models.observer).toBe(SESSION_MODEL);
  });
});

describe('session deletion', () => {
  test('deleting the observed session leaves no helper keys in plugin storage', async () => {
    const harness = await host({ observer: { model: ALT } });
    const { parent, runtime } = await session(harness, 'deletion');
    answer(harness, 'ECHO');
    expect((await observe(runtime, parent.id, [userMessage(parent.id, 'ECHO')])).observed).toBe(true);

    const ctx = runtime.ctxFor(parent.id)!;
    const keys = async () =>
      (await ctx.storage.scan({ prefix: `helper/${parent.id}/` })).entries.map(entry => entry.key);
    expect(await keys()).toEqual([`helper/${parent.id}/${ALT_MODEL.providerID}/${ALT_MODEL.id}`]);

    await harness.sdk.sessions.remove({ sessionID: parent.id });

    await until(keys, left => left.length === 0);
  });
});

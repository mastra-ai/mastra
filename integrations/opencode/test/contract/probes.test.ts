import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { ALT_MODEL, sharedRuntime, startHarness, until } from './harness.js';
import type { Harness } from './harness.js';
import { PROBE_PLUGIN, probe, record, textOf } from './probe.js';
import type { RecordedCall } from './probe.js';

// Host probes S1 to S5 from the design plan's spike table.

let harness: Harness;

beforeAll(async () => {
  harness = await startHarness({
    packages: [PROBE_PLUGIN],
    // The probe registers `observer` with the session's provider; config must win.
    config: { agents: { observer: { model: `${ALT_MODEL.providerID}/${ALT_MODEL.id}` } } },
  });
  // Rewritten helper requests carry PROBE-REWRITTEN and the nonce; answer with the nonce.
  harness.model.script(request => {
    const prompt = request.user.find(text => text.startsWith('PROBE-REWRITTEN '));
    if (!prompt) return undefined;
    return { text: `OBSERVED ${prompt.slice('PROBE-REWRITTEN '.length)}`, usage: { input: 123, output: 7 } };
  });
});

afterAll(async () => {
  await harness?.close();
});

/** The `context` calls recorded for one session, oldest first. */
const contextCalls = (sessionID: string): RecordedCall[] =>
  probe().context.filter(call => call.sessionID === sessionID);

describe('S1 model path', () => {
  test('config overrides the hidden agent model registered by a plugin', async () => {
    await harness.session('s1-agent');
    await harness.plugin('s1-agent', 'mastra-om-probe');
    const agent = await harness.sdk.agent.get({ agentID: 'observer', location: harness.location('s1-agent') });
    expect(agent.data.model).toEqual({ providerID: ALT_MODEL.providerID, id: ALT_MODEL.id });
    expect(agent.data.hidden).toBe(true);
    expect(agent.data.mode).toBe('primary');
  });

  test('a helper child session generates with the rewritten request from inside the parent context hook', async () => {
    const parent = await harness.session('s1-hook');
    probe().triggers.add(parent.id);
    const end = await harness.prompt(parent.id, 'Start the turn.');
    expect(end.type).toBe('session.execution.succeeded');

    const result = probe().helper.find(entry => entry.parentID === parent.id && entry.via === 'context-hook');
    // No deadlock: the call returned while the parent's context hook was still running.
    expect(result?.error).toBeUndefined();
    expect(result?.text).toBe(`OBSERVED ${result?.nonce}`);
    expect(result?.tokens?.input).toBe(123);
    expect(result?.tokens?.output).toBe(7);

    // The request reached the model as the generate hook rewrote it, on the configured model.
    const sent = harness.model.requests.find(request =>
      request.user.some(text => text === `PROBE-REWRITTEN ${result?.nonce}`),
    );
    expect(sent?.model).toBe(ALT_MODEL.id);
    expect(sent?.tools).toEqual([]);
    expect(sent?.system).toEqual(['PROBE-SYSTEM']);
    expect(sent?.user).toEqual([`PROBE-REWRITTEN ${result?.nonce}`]);

    // The generate hook saw the helper session, the observer agent and its model.
    const hooked = probe().generate.find(call => call.sessionID === result?.childID);
    expect(hooked?.agent).toBe('observer');
    // The request also names the model's variant (`default`).
    expect(hooked?.model).toMatchObject({ providerID: ALT_MODEL.providerID, id: ALT_MODEL.id });

    const child = await harness.sdk.sessions.get({ sessionID: result!.childID! });
    expect(child.parentID).toBe(parent.id);
    // `ctx.session.generate` runs the generate hook only, never the context hook, so the plugin's
    // own context hook does not see helper requests.
    expect(contextCalls(child.id)).toEqual([]);
  });

  test('a helper request from background work completes while the parent turn runs', async () => {
    const parent = await harness.session('s1-background');
    await harness.plugin('s1-background', 'mastra-om-probe');
    const ctx = probe().contexts.find(
      context => context.location.directory === harness.location('s1-background').directory,
    );
    expect(ctx).toBeDefined();

    // The parent's model request is held until the helper request has reached the model, so the
    // helper call provably runs while the parent turn is in flight.
    const order: string[] = [];
    let helperArrived!: () => void;
    const arrived = new Promise<void>(resolve => (helperArrived = resolve));
    const removeHelperWatch = harness.model.script(request => {
      if (request.user.some(text => text.startsWith('PROBE-REWRITTEN '))) {
        order.push('helper-request');
        helperArrived();
      }
      return undefined;
    });
    const removeParentHold = harness.model.script(async request => {
      if (!request.user.includes('Run while the Observer works.') || request.tools.length === 0) return undefined;
      order.push('parent-request');
      await arrived;
      order.push('parent-reply');
      return { text: 'Parent answer after the helper.' };
    });
    try {
      const turn = harness.prompt(parent.id, 'Run while the Observer works.');
      await until(
        () => order,
        list => list.includes('parent-request'),
      );
      const result = await probe().helperCall(ctx!, parent.id, 'background');
      expect((await turn).type).toBe('session.execution.succeeded');
      expect(result.error).toBeUndefined();
      expect(result.text).toBe(`OBSERVED ${result.nonce}`);
      expect(order).toEqual(['parent-request', 'helper-request', 'parent-reply']);
    } finally {
      // Releases a parent reply still held when the helper request never came, so the turn ends
      // and the test fails on its assertion instead of the timeout.
      helperArrived();
      removeParentHold();
      removeHelperWatch();
    }
  });
});

describe('S2 storage', () => {
  test('the plugin opens a LibSQL file database inside the host and reads back what it writes', async () => {
    await harness.session('s2');
    await harness.plugin('s2', 'mastra-om');
    const file = path.join(process.env.XDG_DATA_HOME!, 'opencode', 'plugins', 'mastra-om', 'memory.db');
    expect(existsSync(file)).toBe(true);

    // The runtime the built plugin created inside the host, through its own module copy.
    const runtime = sharedRuntime()?.runtime as unknown as {
      engine(sessionID: string): { getStorage(): MemoryStorageLike };
    };
    const storage = runtime.engine('ses_probe_s2').getStorage();
    const now = new Date();
    await storage.saveThread({
      thread: { id: 'ses_probe_s2', resourceId: 'probe', title: 'S2', createdAt: now, updatedAt: now, metadata: {} },
    });
    const thread = await storage.getThreadById({ threadId: 'ses_probe_s2' });
    expect(thread?.title).toBe('S2');
  });
});

/** The part of Mastra's memory storage the S2 probe calls. */
interface MemoryStorageLike {
  saveThread(input: { thread: Record<string, unknown> }): Promise<unknown>;
  getThreadById(input: { threadId: string }): Promise<{ title?: string } | null>;
}

describe('S3 hook shape', () => {
  test('a tool loop shows one assistant message with an id per step and tool results without ids', async () => {
    const session = await harness.session('s3');
    harness.model.enqueue(
      {
        toolCalls: [
          { name: 'shell', input: { command: 'echo probe-one' } },
          { name: 'shell', input: { command: 'echo probe-two' } },
        ],
        reasoning: 'Two commands first.',
      },
      { toolCalls: [{ name: 'shell', input: { command: 'echo probe-three' } }] },
      { text: 'All three commands ran.' },
    );
    const end = await harness.prompt(session.id, 'Run the probe commands.');
    expect(end.type).toBe('session.execution.succeeded');

    const calls = contextCalls(session.id);
    record('tool-loop', calls);
    expect(calls).toHaveLength(3);

    const stored = await harness.sdk.sessions.context({ sessionID: session.id });
    const storedAssistants = stored.filter(row => row.type === 'assistant').map(row => row.id);
    const storedUsers = stored.filter(row => row.type === 'user').map(row => row.id);

    calls.forEach((call, step) => {
      const assistants = call.messages.filter(message => message.role === 'assistant');
      const tools = call.messages.filter(message => message.role === 'tool');
      const users = call.messages.filter(message => message.role === 'user');
      // Step n sees the n assistant messages of earlier steps, each with its own stored row id.
      expect(assistants).toHaveLength(step);
      expect(assistants.map(message => message.id)).toEqual(storedAssistants.slice(0, step));
      // Tool results carry no id; they belong to the assistant message before them.
      for (const tool of tools) expect(tool.id).toBeUndefined();
      expect(users.map(message => message.id)).toEqual(storedUsers);

      // Each assistant message is followed right away by one tool message per call, in call order.
      call.messages.forEach((message, index) => {
        if (message.role !== 'assistant') return;
        const calledIds = message.content.filter(part => part.type === 'tool-call').map(part => part.id);
        const following = call.messages.slice(index + 1, index + 1 + calledIds.length);
        expect(following.map(next => next.role)).toEqual(calledIds.map(() => 'tool'));
        expect(following.map(next => next.content.map(part => part.id))).toEqual(calledIds.map(id => [id]));
      });

      // Only user, assistant and tool messages: no system-update messages, and no effort parts.
      expect(new Set(call.messages.map(message => message.role))).toEqual(
        new Set(step === 0 ? ['user'] : ['user', 'assistant', 'tool']),
      );
      expect(call.messages.flatMap(message => message.content).some(part => part.type === 'effort')).toBe(false);
    });

    // The reasoning the model streamed in the first step is kept in that assistant message.
    const firstStep = calls[2]!.messages.find(message => message.role === 'assistant');
    expect(firstStep?.content[0]).toMatchObject({ type: 'reasoning', text: 'Two commands first.' });
    // Three model calls made three assistant rows; the last one holds the final text.
    expect(storedAssistants).toHaveLength(3);
  });
});

describe('S4 compaction', () => {
  test('a compaction hook result with custom metadata and keepID is what the next context call sees', async () => {
    const session = await harness.session('s4');
    await harness.prompt(session.id, 'First request before compaction.');
    await harness.prompt(session.id, 'Second request, kept after compaction.');
    const before = await harness.sdk.sessions.context({ sessionID: session.id });
    const keep = before.filter(row => row.type === 'user').at(-1)!;

    probe().compactionResult = event =>
      event.sessionID === session.id
        ? { summary: 'PROBE-SUMMARY', metadata: { 'mastra-om': { cursor: 42 }, keepID: keep.id } }
        : undefined;
    try {
      await harness.sdk.sessions.compact({ sessionID: session.id });
      await harness.waitFor('session.compaction.ended', event => event.data.sessionID === session.id);
    } finally {
      probe().compactionResult = undefined;
    }
    const seen = contextCalls(session.id).length;
    await harness.prompt(session.id, 'Third request after compaction.');
    const after = contextCalls(session.id).slice(seen);
    record('after-compaction', after);

    // The next call sees one checkpoint user message, then the new prompt. The checkpoint carries
    // the hook's metadata merged with the host's `keepID` (ours) and `recent`. The kept range from
    // `keepID` on is not replayed as messages: it is serialized as text inside the checkpoint.
    const [checkpoint, prompt, ...rest] = after[0]!.messages;
    expect(rest).toEqual([]);
    expect(checkpoint?.role).toBe('user');
    expect(checkpoint?.id).toBeDefined();
    expect(checkpoint?.metadata).toMatchObject({ 'mastra-om': { cursor: 42 }, keepID: keep.id });
    expect(textOf(checkpoint!)).toContain('<summary>\nPROBE-SUMMARY\n</summary>');
    expect(textOf(checkpoint!)).toContain('[User]: Second request, kept after compaction.');
    expect(textOf(checkpoint!)).not.toContain('First request before compaction.');
    expect(prompt?.role).toBe('user');
    expect(textOf(prompt!)).toBe('Third request after compaction.');
    expect(probe().compaction.some(call => call.sessionID === session.id)).toBe(true);
  });

  test('a provider overflow calls the compaction hook and retries the step once', async () => {
    const session = await harness.session('s4-overflow');
    await harness.prompt(session.id, 'Fill the context.');
    const compactions = probe().compaction.filter(call => call.sessionID === session.id).length;
    const seen = contextCalls(session.id).length;

    probe().compactionResult = event =>
      event.sessionID === session.id
        ? { summary: 'PROBE-OVERFLOW-SUMMARY', metadata: { 'mastra-om': { cursor: 7 } } }
        : undefined;
    harness.model.enqueue({ overflow: true }, { text: 'Answer after the retry.' });
    try {
      const end = await harness.prompt(session.id, 'This request overflows.');
      expect(end.type).toBe('session.execution.succeeded');
    } finally {
      probe().compactionResult = undefined;
    }
    const after = contextCalls(session.id).slice(seen);
    record('overflow-retry', after);

    expect(probe().compaction.filter(call => call.sessionID === session.id)).toHaveLength(compactions + 1);
    // One call before the overflow, one retry after the compaction.
    expect(after).toHaveLength(2);
    // The retry sees only the checkpoint: the request that overflowed is folded into its recent
    // context, and the host fills in `keepID` when the hook gives none.
    const retry = after[1]!.messages;
    expect(retry).toHaveLength(1);
    expect(textOf(retry[0]!)).toContain('PROBE-OVERFLOW-SUMMARY');
    expect(textOf(retry[0]!)).toContain('[User]: This request overflows.');
    expect(retry[0]?.metadata).toMatchObject({ 'mastra-om': { cursor: 7 }, keepID: expect.any(String) });
    const stored = await harness.sdk.sessions.context({ sessionID: session.id });
    expect(
      stored.some(row => row.type === 'assistant' && JSON.stringify(row).includes('Answer after the retry.')),
    ).toBe(true);
  });
});

describe('S5 module sharing', () => {
  test('two locations evaluate the plugin module twice and share one runtime', async () => {
    await harness.session('s5-a');
    await harness.session('s5-b');
    await harness.plugin('s5-a', 'mastra-om');
    await harness.plugin('s5-b', 'mastra-om');
    const a = harness.location('s5-a').directory;
    const b = harness.location('s5-b').directory;

    // One evaluation of the probe plugin's module per location (the probe counts its own; this
    // does not count evaluations of @mastra/opencode): module state is not shared.
    const setups = probe().setups;
    expect(setups).toContain(a);
    expect(setups).toContain(b);
    expect(probe().evaluations.length).toBe(setups.length);
    expect(new Set(probe().evaluations).size).toBe(probe().evaluations.length);

    // The built plugin's runtime on globalThis holds both locations' registrations.
    const registered = await until(
      () => sharedRuntime()?.runtime?.registered,
      map => map !== undefined && map.has(a) && map.has(b),
    );
    expect(registered?.get(a)).toEqual(registered?.get(b));
  });
});

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { MastraOm } from '../../src/rpc.js';
import { REQUEST_LINE, SUMMARY_DETACHED } from '../../src/server/compaction.js';
import { resourceIdOf } from '../../src/server/mirror.js';
import { existingMemo } from '../../src/server/turn-state.js';
import { startHarness, until } from './harness.js';
import type { ChatRequest, Harness } from './harness.js';
import {
  AFTER_PLUGIN,
  agentRequests,
  beforePlugin,
  bulk,
  coverage,
  invalid,
  runtime,
  scriptMemoryModels,
  texts,
  units,
} from './memory.js';

// `/memory detach` in a real OpenCode host, on a model with a 100,000-token window.

let harness: Harness;

// OpenCode's own summary request ends with its summary prompt, a first or an updating one.
const isOpenCodeSummary = (request: ChatRequest) =>
  /summarize the conversation above|Update the existing checkpoint/.test(JSON.stringify(request.messages));

beforeAll(async () => {
  harness = await startHarness({
    options: { observation: { messageTokens: 5_000 } },
    plugins: [beforePlugin],
    packages: [AFTER_PLUGIN],
    limits: { session: { context: 100_000, output: 8_000 } },
  });
  scriptMemoryModels(harness);
});

afterAll(async () => {
  await harness?.close();
});

const KEPT = 'Small request kept beside the summary.';

async function managedSession(name: string, prompts: number, tokens: number) {
  const session = await harness.session(name);
  await harness.plugin(name, 'mastra-om');
  for (let index = 0; index < prompts; index++) {
    await harness.prompt(session.id, `ASK${index}: ${bulk(`ASK${index}`, tokens)}`);
  }
  await harness.prompt(session.id, KEPT);
  await until(
    async () =>
      (await runtime().engine(session.id).getRecord(session.id, resourceIdOf(session.id)))?.activeObservations,
    observations => Boolean(observations),
  );
  return session;
}

function detach(name: string, input: { scope: 'session' | 'all'; sessionID?: string }) {
  return harness.sdk.rpc(MastraOm).detach(input, { location: harness.location(name) });
}

// A compaction runs as an execution of its own: a prompt sent before it ends would take its end event.
async function compactionSettled(sessionID: string) {
  const ours = (event: Harness['events'][number]) => (event.data as { sessionID?: string }).sessionID === sessionID;
  await until(() => {
    const ended = harness.events.findLastIndex(
      event => (event.type === 'session.compaction.ended' || event.type === 'session.compaction.failed') && ours(event),
    );
    return ended !== -1 && harness.events.slice(ended).some(e => e.type === 'session.execution.succeeded' && ours(e));
  }, Boolean);
}

async function rows(sessionID: string) {
  return harness.sdk.sessions.context({ sessionID });
}

describe('detach', () => {
  test('a session that fits the model is handed back as is: the next request is the raw history', async () => {
    const session = await managedSession('detach-flag', 3, 2_500);

    expect(await detach('detach-flag', { scope: 'session', sessionID: session.id })).toEqual({
      flagged: 1,
      summarized: 0,
      failed: [],
    });
    expect(runtime().status.get(session.id)).toMatchObject({ managed: false, reason: 'detached' });

    const since = harness.model.requests.length;
    await harness.prompt(session.id, 'First request after detaching.');
    const [request] = agentRequests(harness, since);
    const all = texts(request!).join('\n');
    for (const label of ['ASK0 item 0', 'ASK1 item 0', 'ASK2 item 0', KEPT]) expect(all).toContain(label);
    expect(request!.system.join('\n')).not.toContain('<observations>');
    expect(all).not.toContain('<system-reminder>');
    expect(invalid(request!.messages)).toEqual([]);
    expect((await rows(session.id)).some(row => row.type === 'compaction')).toBe(false);
  });

  test('a session too large for the model gets a summary that stands on its own, and attach brings memory back', async () => {
    const session = await managedSession('detach-big', 7, 9_000);
    const since = harness.model.requests.length;

    expect(await detach('detach-big', { scope: 'session', sessionID: session.id })).toEqual({
      flagged: 0,
      summarized: 1,
      failed: [],
    });

    expect(harness.model.requests.slice(since).filter(isOpenCodeSummary)).toEqual([]);
    const [checkpoint] = await rows(session.id);
    expect(checkpoint).toMatchObject({ type: 'compaction', status: 'completed' });
    const summary = (checkpoint as { summary: string }).summary;
    expect(summary.startsWith(SUMMARY_DETACHED)).toBe(true);
    expect(summary).toContain('Observation');
    expect(summary).not.toContain('observation-group');
    expect(summary).not.toContain('--- message boundary');
    // The kept request already has its reply.
    expect(summary).not.toContain(REQUEST_LINE);
    console.log(summary.split('\n').slice(0, 25).join('\n'));
    const om = runtime().engine(session.id);
    const record = (await om.getRecord(session.id, resourceIdOf(session.id)))!;
    expect(om.getUnobservedMessages(await units(session.id), record)).toEqual([]);

    await compactionSettled(session.id);
    const next = harness.model.requests.length;
    await harness.prompt(session.id, 'First request after the summary.');
    const [request] = agentRequests(harness, next);
    const all = texts(request!).join('\n');
    expect(all).toContain('<conversation-checkpoint>');
    expect(all).toContain(SUMMARY_DETACHED);
    expect(all).toContain(KEPT);
    expect(all).not.toContain('ASK0 item 0');
    expect(request!.system.join('\n')).not.toContain('<observations>');
    expect(invalid(request!.messages)).toEqual([]);

    await harness.sdk.rpc(MastraOm).attach({ sessionID: session.id }, { location: harness.location('detach-big') });
    await until(
      () => runtime().status.get(session.id),
      status => status.managed,
    );
    const back = harness.model.requests.length;
    await harness.prompt(session.id, 'First request after attaching again.');
    const [attached] = agentRequests(harness, back);
    expect(attached!.system.join('\n')).toContain('<observations>');
    expect(texts(attached!).join('\n')).not.toContain(SUMMARY_DETACHED);
    expect(invalid(attached!.messages)).toEqual([]);
    expect(coverage(session.id)).toEqual([]);
  });

  test('a plugin checkpoint in view takes the summary path; with nothing to compact the session stays managed', async () => {
    const session = await managedSession('detach-checkpoint', 3, 2_500);
    await harness.sdk.sessions.compact({ sessionID: session.id });
    await harness.waitFor('session.compaction.ended', event => event.data.sessionID === session.id);

    const refused = await detach('detach-checkpoint', { scope: 'session', sessionID: session.id });
    expect(refused).toMatchObject({ flagged: 0, summarized: 0, failed: [{ sessionID: session.id }] });
    expect(runtime().status.get(session.id).managed).toBe(true);

    await compactionSettled(session.id);
    await harness.prompt(session.id, 'One request after the plugin checkpoint.');
    expect(await detach('detach-checkpoint', { scope: 'session', sessionID: session.id })).toEqual({
      flagged: 0,
      summarized: 1,
      failed: [],
    });
    const [checkpoint] = await rows(session.id);
    expect((checkpoint as { summary: string }).summary.startsWith(SUMMARY_DETACHED)).toBe(true);
  });

  test('an OpenCode summary written over a plugin checkpoint takes the summary path', async () => {
    const session = await managedSession('detach-opencode', 3, 2_500);
    await harness.sdk.sessions.compact({ sessionID: session.id });
    await harness.waitFor('session.compaction.ended', event => event.data.sessionID === session.id);
    await compactionSettled(session.id);
    // The Observer fails from here, so OpenCode summarizes on its own from the pointer checkpoint.
    const unscript = harness.model.script(request => {
      if (isOpenCodeSummary(request)) return { text: '## Objective\n- OPENCODE-OWN-SUMMARY\n## Requirements\n- none' };
      const observer = request.tools.length === 0 && request.system.join('\n').includes('memory consciousness');
      return observer ? { status: 401, body: { error: { message: 'Invalid API key' } } } : undefined;
    });
    for (const label of ['LATEONE', 'LATETWO']) await harness.prompt(session.id, `${label}: ${bulk(label, 2_000)}`);
    await harness.sdk.sessions.compact({ sessionID: session.id });
    await until(
      async () => (await rows(session.id))[0],
      row => (row as { summary?: string } | undefined)?.summary?.includes('OPENCODE-OWN-SUMMARY') === true,
    );
    unscript();
    await compactionSettled(session.id);
    // As once the five-minute pause after the failure ends.
    delete existingMemo(runtime(), session.id)!.pausedUntil;
    await harness.prompt(session.id, 'One request after OpenCode summarized.');
    expect(JSON.stringify(await rows(session.id))).not.toContain('"mastra-om"');

    expect((await detach('detach-opencode', { scope: 'session', sessionID: session.id })).summarized).toBe(1);
    const [checkpoint] = await rows(session.id);
    expect((checkpoint as { summary: string }).summary.startsWith(SUMMARY_DETACHED)).toBe(true);
  });

  test('detach all hands back every managed session in every project and skips detached ones', async () => {
    const first = await managedSession('detach-all-a', 3, 2_500);
    const second = await managedSession('detach-all-b', 3, 2_500);
    const managed = [first.id, second.id];

    const result = await detach('detach-all-a', { scope: 'all' });

    expect(result.failed).toEqual([]);
    for (const id of managed) expect(runtime().status.get(id)).toMatchObject({ managed: false, reason: 'detached' });
    expect(await detach('detach-all-b', { scope: 'all' })).toEqual({ flagged: 0, summarized: 0, failed: [] });
  });
});

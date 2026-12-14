import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { MastraOm } from '../../src/rpc.js';
import type { RpcStatus } from '../../src/rpc.js';
import { resourceIdOf } from '../../src/server/mirror.js';
import { startHarness, until } from './harness.js';
import type { Harness } from './harness.js';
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

// Revert, fork and attach through the SDK and RPC in a real OpenCode host.

let harness: Harness;
let models: ReturnType<typeof scriptMemoryModels>;

beforeAll(async () => {
  harness = await startHarness({
    options: { observation: { messageTokens: 5_000 } },
    plugins: [beforePlugin],
    packages: [AFTER_PLUGIN],
  });
  models = scriptMemoryModels(harness);
});

afterAll(async () => {
  await harness?.close();
});

async function userRow(sessionID: string, text: string): Promise<string> {
  const rows = await harness.sdk.sessions.context({ sessionID });
  return rows.findLast(row => row.type === 'user' && row.text.startsWith(text))!.id;
}

describe('host history changes', () => {
  test('a revert drops the undone units and the next request is valid without them', async () => {
    const session = await harness.session('revert');
    await harness.plugin('revert', 'mastra-om');
    await harness.prompt(session.id, 'Keep this request.');
    await harness.prompt(session.id, 'UNDONE request.');
    const undone = await userRow(session.id, 'UNDONE');
    expect((await units(session.id)).map(unit => unit.id)).toContain(undone);

    await harness.sdk.sessions.revert.stage({ sessionID: session.id, messageID: undone, files: false });
    await harness.waitFor('session.revert.staged', event => event.data.sessionID === session.id);
    const since = harness.model.requests.length;
    await harness.prompt(session.id, 'Do it differently.');
    await harness.waitFor('session.revert.committed', event => event.data.sessionID === session.id);

    await until(
      async () => (await units(session.id)).map(unit => unit.id),
      ids => !ids.includes(undone),
    );
    const [request] = agentRequests(harness, since);
    expect(texts(request!).join('\n')).not.toContain('UNDONE');
    expect(texts(request!)).toEqual(['Keep this request.', expect.any(String), 'Do it differently.']);
    expect(invalid(request!.messages)).toEqual([]);
    expect((await units(session.id)).map(unit => unit.id)).toContain(await userRow(session.id, 'Do it differently.'));
    expect(coverage(session.id)).toEqual([]);
  });

  test('a fork starts with a copy of the parent memory and its next request is valid', async () => {
    const parent = await harness.session('fork');
    await harness.plugin('fork', 'mastra-om');
    await harness.prompt(parent.id, 'Parent request one.');
    await harness.prompt(parent.id, 'Parent request two.');

    const fork = await harness.sdk.sessions.fork({ sessionID: parent.id });
    await until(
      () => runtime().status.recent(fork.id),
      entries => entries.some(entry => entry.kind === 'fork' && entry.text.includes('Memory was copied')),
    );
    const parentUnits = await units(parent.id);
    const forkUnits = await units(fork.id);
    expect(forkUnits).toHaveLength(parentUnits.length);
    expect(forkUnits.every(unit => !parentUnits.some(other => other.id === unit.id))).toBe(true);
    expect(await runtime().engine(fork.id).getRecord(fork.id, resourceIdOf(fork.id))).not.toBeNull();

    const since = harness.model.requests.length;
    await harness.prompt(fork.id, 'Fork request.');
    const [request] = agentRequests(harness, since);
    const all = texts(request!).join('\n');
    expect(all.split('Parent request one.')).toHaveLength(2);
    expect(texts(request!).at(-1)).toBe('Fork request.');
    expect(invalid(request!.messages)).toEqual([]);
    expect(runtime().status.get(fork.id).managed).toBe(true);
    expect(coverage(fork.id)).toEqual([]);
  });

  test('attach over RPC observes a session that started as a backlog', async () => {
    const session = await harness.session('attach');
    await harness.plugin('attach', 'mastra-om');
    await harness.prompt(session.id, `BACKLOG: ${bulk('BACKLOG', 20_000)}`);
    // Precondition: the driver's first call found more history than one blocking observation
    // should take, which is what makes a session a backlog.
    expect(runtime().status.get(session.id)).toMatchObject({ managed: false, reason: 'backlog' });
    const observed = models.observer.length;
    // As after a restart, asked through another project: attach takes the session's own project
    // and the values its hook stored.
    const stored = runtime().session(session.id).config;
    delete runtime().session(session.id).config;
    delete runtime().session(session.id).project;
    runtime().status.reset(session.id);

    const rpc = harness.sdk.rpc(MastraOm);
    await rpc.attach({ sessionID: session.id }, { location: harness.location('revert') });
    await until(
      () => runtime().status.get(session.id),
      status => status.managed,
    );
    expect(models.observer.length).toBeGreaterThan(observed);
    const { project, thresholds } = stored!;
    expect(runtime().session(session.id).config).toMatchObject({ project, thresholds });
    // No status event the attach published reads thresholds of 0.
    const published = harness.events
      .filter(event => (event.type as string) === 'rpc.mastra-om.status.changed')
      .map(event => (event.data as { status: RpcStatus }).status)
      .filter(status => status.sessionID === session.id);
    expect(published.some(status => status.attach !== undefined)).toBe(true);
    expect(published.filter(status => status.messageThreshold === 0)).toEqual([]);

    const since = harness.model.requests.length;
    await harness.prompt(session.id, 'Continue after attaching.');
    const [request] = agentRequests(harness, since);
    expect(request!.system.join('\n')).toContain('<observations>');
    expect(texts(request!).join('\n')).not.toContain('BACKLOG item 0');
    expect(texts(request!).at(-1)).toBe('Continue after attaching.');
    expect(invalid(request!.messages)).toEqual([]);
    expect(coverage(session.id)).toEqual([]);
  });

  test('detach sends the conversation unchanged; a clear keeps it detached, and attach brings memory back', async () => {
    const session = await harness.session('detach');
    await harness.plugin('detach', 'mastra-om');
    await harness.prompt(session.id, `EARLY: ${bulk('EARLY', 3_000)}`);
    const rpc = harness.sdk.rpc(MastraOm);
    const location = { location: harness.location('detach') };
    await rpc.detach({ sessionID: session.id }, location);

    let since = harness.model.requests.length;
    await harness.prompt(session.id, 'While detached.');
    let [request] = agentRequests(harness, since);
    expect(request!.system.join('\n')).not.toContain('<observations>');
    expect(texts(request!)).toEqual([expect.stringContaining('EARLY'), expect.any(String), 'While detached.']);
    await rpc.clear({ sessionID: session.id }, location);
    expect(runtime().status.get(session.id)).toMatchObject({ managed: false, reason: 'detached' });

    await rpc.attach({ sessionID: session.id }, location);
    await until(
      () => runtime().status.get(session.id),
      status => status.managed,
    );
    since = harness.model.requests.length;
    await harness.prompt(session.id, 'After attaching again.');
    [request] = agentRequests(harness, since);
    expect(request!.system.join('\n')).toContain('<observations>');
    expect(invalid(request!.messages)).toEqual([]);
    expect(coverage(session.id)).toEqual([]);
  });

  test('deleting a detached session removes its stored configuration', async () => {
    const session = await harness.session('detach-delete');
    await harness.plugin('detach-delete', 'mastra-om');
    await harness.prompt(session.id, 'Hello.');
    const location = { location: harness.location('detach-delete') };
    await harness.sdk.rpc(MastraOm).detach({ sessionID: session.id }, location);
    const { storage } = runtime().projectFor(session.id)!.ctx;
    expect(await storage.get(`session/${session.id}`)).toMatchObject({ reason: 'detached' });

    await harness.sdk.sessions.remove({ sessionID: session.id });
    await until(
      () => storage.get(`session/${session.id}`),
      stored => stored === undefined,
      10_000,
    );
  });
});

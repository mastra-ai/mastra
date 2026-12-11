import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parseOptions } from '../config.js';
import { toolLoop, user } from './__fixtures__/hook-messages.js';
import type { HookMessage, MastraDBMessage, RuntimeFactories, Status, UnitDraft } from './contracts.js';
import { createMirror } from './mirror.js';
import { getRuntime } from './runtime.js';
import type { ProcessRuntime } from './runtime.js';
import { toUnits } from './units.js';

// The mirror runs inside the plugin's real runtime over its real LibSQL file, pointed at a
// throwaway data directory. The other factories are local so the test does not depend on what
// the model, status and attach modules become.
const factories: RuntimeFactories = {
  roleModel: () => () => {
    throw new Error('No model call is expected in mirror tests');
  },
  statusStore: () => ({
    writer: () => ({ custom: async () => {} }),
    set: () => {},
    get: (sessionID) => ({ sessionID }) as Status,
    activity: () => {},
    recent: () => [],
    reset: () => {},
    subscribe: () => () => {},
  }),
  mirror: createMirror,
  attach: async () => {
    throw new Error('unavailable');
  },
};

let root: string;
let home: string;
let tests = 0;
let previousHome: string | undefined;
let runtime: ProcessRuntime;
let sessionCounter = 0;

/** Starts the plugin runtime the way `src/index.ts` does. */
async function start(): Promise<ProcessRuntime> {
  const started = getRuntime(parseOptions({}), factories);
  await started.ready();
  return started;
}

/** A session id no other test uses. */
function session(): string {
  sessionCounter += 1;
  return `ses_mirror_${sessionCounter}`;
}

/** Every stored row of a session, straight from storage. */
async function rows(sessionID: string): Promise<MastraDBMessage[]> {
  const { messages } = await runtime.engine(sessionID).getStorage().listMessages({ threadId: sessionID, perPage: false });
  return messages;
}

/** Text of a stored message's text parts. */
function text(message: MastraDBMessage | undefined): string {
  return (message?.content.parts ?? []).flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('');
}

/** `createdAt` of a stored message in ms. */
function time(message: MastraDBMessage): number {
  return new Date(message.createdAt).getTime();
}

/** Stores a row through the engine, the way fork or attach would, bypassing the mirror. */
async function storeDirectly(sessionID: string, id: string, body: string, at: Date): Promise<void> {
  const message: MastraDBMessage = {
    id,
    role: 'user',
    createdAt: at,
    threadId: sessionID,
    resourceId: sessionID,
    type: 'text',
    content: { format: 2, parts: [{ type: 'text', text: body }] },
  };
  await runtime.engine(sessionID).persistMessages([message], sessionID, sessionID);
}

/**
 * Removes a directory, tolerating the database files Windows still holds after the store closed.
 * On Windows the lock outlasts every retry inside the worker (ten retries cost about 3 s per test
 * and still fail), so the per-test call tries once and only the final cleanup retries.
 */
function removeDirectory(directory: string, retries = 0): void {
  try {
    rmSync(directory, { recursive: true, force: true, maxRetries: retries, retryDelay: 50 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EBUSY' && code !== 'EPERM') throw error;
  }
}

// A database per test: OpenCode message ids are unique across sessions, and the fixtures reuse them.
beforeAll(() => {
  previousHome = process.env.XDG_DATA_HOME;
  // Earlier runs leave their directory behind on Windows; their workers have exited, so it can go.
  for (const entry of readdirSync(os.tmpdir())) {
    if (!entry.startsWith('mastra-om-mirror-')) continue;
    const directory = path.join(os.tmpdir(), entry);
    // A recent directory may belong to a run in a parallel worktree that is still using it.
    if (Date.now() - statSync(directory).mtimeMs < 10 * 60_000) continue;
    removeDirectory(directory, 10);
  }
  root = mkdtempSync(path.join(os.tmpdir(), 'mastra-om-mirror-'));
});

beforeEach(async () => {
  tests += 1;
  home = path.join(root, String(tests));
  process.env.XDG_DATA_HOME = home;
  runtime = await start();
});

afterEach(async () => {
  await runtime.dispose();
  removeDirectory(home);
});

afterAll(() => {
  if (previousHome === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = previousHome;
  removeDirectory(root, 10);
});

describe('mirror sync', () => {
  it('stores units with the message shape the engine reads', async () => {
    const sessionID = session();
    const { units } = toUnits(toolLoop());
    const drafts = units.map((unit) =>
      unit.role === 'assistant' ? { ...unit, model: { provider: 'anthropic', modelId: 'claude-sonnet-4-5' } } : unit,
    );

    const { stored, added } = await runtime.mirror.sync(sessionID, drafts);

    expect(added.map((message) => message.id)).toEqual(['msg_01', 'msg_02', 'msg_03', 'msg_04', 'msg_05']);
    expect(stored.map((message) => message.id)).toEqual(added.map((message) => message.id));
    for (const message of stored) {
      expect(message.threadId).toBe(sessionID);
      expect(message.resourceId).toBe(sessionID);
      expect(message.type).toBe('text');
      expect(message.content.format).toBe(2);
      // Idle activation measures from the newest part's createdAt.
      expect(message.content.parts.map((part) => part.createdAt)).toEqual(message.content.parts.map(() => time(message)));
    }
    const assistant = stored.find((message) => message.id === 'msg_03')!;
    expect(assistant.content.metadata).toEqual({ provider: 'anthropic', modelId: 'claude-sonnet-4-5' });
    expect(stored.find((message) => message.id === 'msg_01')!.content.metadata).toBeUndefined();

    const thread = await runtime.engine(sessionID).getStorage().getThreadById({ threadId: sessionID });
    expect(thread?.resourceId).toBe(sessionID);
  });

  it('keeps the plugin checkpoint cursor and never writes the engine-owned mastra key', async () => {
    const sessionID = session();
    const checkpoint = user('msg_01', 'summary', { keepID: 'msg_02', 'mastra-om': { cursor: 1_765_000_000_000 } });
    const sealedLooking = user('msg_02', 'hello', { mastra: { sealed: true } });

    const { stored } = await runtime.mirror.sync(sessionID, toUnits([checkpoint, sealedLooking]).units);

    expect(stored[0]!.content.metadata).toEqual({ 'mastra-om': { cursor: 1_765_000_000_000 } });
    expect(stored[1]!.content.metadata).toBeUndefined();
  });

  it('never rewrites a stored unit, even when the host sends a different copy', async () => {
    const sessionID = session();
    await runtime.mirror.sync(sessionID, toUnits([user('msg_01', 'original')]).units);

    const { stored, added } = await runtime.mirror.sync(sessionID, toUnits([user('msg_01', 'edited by a plugin')]).units);

    expect(added).toEqual([]);
    expect(text(stored[0])).toBe('original');
    expect(text((await rows(sessionID))[0])).toBe('original');
  });

  it('adds nothing when the same list arrives twice, as on a retry', async () => {
    const sessionID = session();
    const { units } = toUnits(toolLoop());
    const first = await runtime.mirror.sync(sessionID, units);

    const second = await runtime.mirror.sync(sessionID, units);

    expect(second.added).toEqual([]);
    expect(second.stored).toEqual(first.stored);
    expect(await rows(sessionID)).toHaveLength(5);
  });

  it('spaces rows seen in the same millisecond at least 2 ms apart, in host order', async () => {
    const sessionID = session();
    const instant = new Date('2026-12-11T10:00:00.000Z');
    const { units } = toUnits(toolLoop());

    await runtime.mirror.sync(sessionID, units.slice(0, 3), () => instant);
    // A clock that goes backwards still cannot place a new unit before a stored one.
    const { stored } = await runtime.mirror.sync(sessionID, units, () => new Date(instant.getTime() - 60_000));

    const times = stored.map(time);
    expect(times[0]).toBe(instant.getTime());
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(2);
  });

  it('gives each unit one row when two syncs of a session overlap', async () => {
    const sessionID = session();
    const { units } = toUnits(toolLoop());

    const [first, second] = await Promise.all([
      runtime.mirror.sync(sessionID, units.slice(0, 3)),
      runtime.mirror.sync(sessionID, units),
    ]);

    const addedIds = [...first.added, ...second.added].map((message) => message.id).sort();
    expect(addedIds).toEqual(['msg_01', 'msg_02', 'msg_03', 'msg_04', 'msg_05']);
    const stored = await rows(sessionID);
    expect(new Set(stored.map(time)).size).toBe(5);
    // Both calls see the same row for a unit they share.
    expect(second.stored.slice(0, 3)).toEqual(first.stored);
  });

  it('returns markers and seals the engine wrote after the previous sync', async () => {
    const sessionID = session();
    const { units } = toUnits(toolLoop());
    await runtime.mirror.sync(sessionID, units.slice(0, 4));
    const om = runtime.engine(sessionID);

    // Background buffering writes both of these onto stored rows, outside any list.
    await om.persistMarkerToStorage(
      { type: 'data-om-observation-end', data: { cycleId: 'cycle-1', operationType: 'observation' } },
      sessionID,
      sessionID,
    );
    const [storedUser] = (await om.getStorage().listMessagesById({ messageIds: ['msg_01'] })).messages;
    await om.persistMessageSeal(storedUser!);

    const { stored } = await runtime.mirror.sync(sessionID, units);

    const marked = stored.find((message) => message.id === 'msg_04')!;
    expect(marked.content.parts.map((part) => part.type)).toContain('data-om-observation-end');
    expect(stored.find((message) => message.id === 'msg_01')!.content.metadata).toMatchObject({
      mastra: { sealed: true },
    });
    // The marker is still on the stored row: the sync did not write the host copy over it.
    const [row] = (await om.getStorage().listMessagesById({ messageIds: ['msg_04'] })).messages;
    expect(row!.content.parts.map((part) => part.type)).toContain('data-om-observation-end');
  });

  it('hands out objects the caller may mutate without affecting the next sync', async () => {
    const sessionID = session();
    const { units } = toUnits(toolLoop());
    const first = await runtime.mirror.sync(sessionID, units);

    // What the engine does to list messages: reassign parts, write seal metadata.
    for (const message of first.stored) {
      message.content.parts = [];
      message.content.metadata = { mastra: { sealed: true } };
    }
    const second = await runtime.mirror.sync(sessionID, units);

    expect(second.stored.every((message) => message.content.parts.length > 0)).toBe(true);
    expect(second.stored.every((message) => message.content.metadata?.mastra === undefined)).toBe(true);
  });

  it('stays insert-only and increasing after a restart', async () => {
    const sessionID = session();
    const { units } = toUnits(toolLoop());
    const before = await runtime.mirror.sync(sessionID, units.slice(0, 3));
    const lastBefore = time(before.stored.at(-1)!);

    await runtime.dispose();
    runtime = await start();
    const after = await runtime.mirror.sync(sessionID, units, () => new Date(lastBefore - 10_000));

    expect(after.added.map((message) => message.id)).toEqual(['msg_04', 'msg_05']);
    expect(time(after.added[0]!)).toBeGreaterThanOrEqual(lastBefore + 2);
  });

  it('does not overwrite a row another path stored after the mirror first read the session', async () => {
    const sessionID = session();
    const [draft] = toUnits([user('msg_01', 'from the host')]).units as [UnitDraft];
    await runtime.mirror.sync(sessionID, []);
    // Fork and attach store rows through the engine without going through this mirror.
    await storeDirectly(sessionID, 'msg_01', 'copied by fork', new Date('2026-12-11T09:00:00.000Z'));

    const { stored, added } = await runtime.mirror.sync(sessionID, [draft]);

    expect(added).toEqual([]);
    expect(text(stored[0])).toBe('copied by fork');
  });

  it('leaves a row with the same id in another session where it is', async () => {
    const sessionID = session();
    const other = session();
    await storeDirectly(other, 'msg_01', 'belongs to the other session', new Date('2026-12-11T09:00:00.000Z'));

    const { stored, added } = await runtime.mirror.sync(sessionID, toUnits([user('msg_01', 'host copy')]).units);

    expect(added).toEqual([]);
    expect(stored).toEqual([]);
    expect(await rows(sessionID)).toEqual([]);
    const [row] = await rows(other);
    expect(text(row)).toBe('belongs to the other session');
  });

  it('tries again for a unit that persistence dropped', async () => {
    const sessionID = session();
    // Persistence strips working-memory tool calls, which leaves this unit with no parts.
    const stripped: UnitDraft = {
      hostId: 'msg_02',
      role: 'assistant',
      origin: 'assistant',
      hookIndexes: [0],
      parts: [
        {
          type: 'tool-invocation',
          toolInvocation: { state: 'result', toolCallId: 'c1', toolName: 'updateWorkingMemory', args: {}, result: 'ok' },
        },
      ],
    };

    const first = await runtime.mirror.sync(sessionID, [stripped]);
    const second = await runtime.mirror.sync(sessionID, [{ ...stripped, parts: [{ type: 'text', text: 'kept' }] }]);

    expect(first.added).toEqual([]);
    expect(second.added.map((message) => message.id)).toEqual(['msg_02']);
  });

  it('does not push later timestamps forward while a dropped draft keeps being retried', async () => {
    const sessionID = session();
    const at = new Date('2026-12-11T10:00:00.000Z');
    const stripped: UnitDraft = {
      hostId: 'msg_02',
      role: 'assistant',
      origin: 'assistant',
      hookIndexes: [1],
      parts: [
        {
          type: 'tool-invocation',
          toolInvocation: { state: 'result', toolCallId: 'c1', toolName: 'updateWorkingMemory', args: {}, result: 'ok' },
        },
      ],
    };
    const [first, next] = toUnits([user('msg_01', 'a'), user('msg_03', 'b')]).units as [UnitDraft, UnitDraft];
    await runtime.mirror.sync(sessionID, [first], () => at);
    for (let retry = 0; retry < 3; retry++) await runtime.mirror.sync(sessionID, [first, stripped], () => at);

    const { added } = await runtime.mirror.sync(sessionID, [first, next], () => at);

    expect(time(added[0]!)).toBe(at.getTime() + 2);
  });
});

/** The units of the last recorded tool-loop call: a user row and two assistant steps with real ids. */
function recordedUnits(): UnitDraft[] {
  const calls = JSON.parse(
    readFileSync(new URL('../../test/fixtures/context/tool-loop.json', import.meta.url), 'utf8'),
  ) as Array<{ messages: HookMessage[] }>;
  return toUnits(calls.at(-1)!.messages).units;
}

/** An id in OpenCode's ascending format: twelve hex digits of time and counter, then fourteen characters. */
function hostId(hex: string): string {
  return `msg_${hex}${'Q'.repeat(14)}`;
}

describe('mirror removeFrom and clear', () => {
  it('removes a unit and every later unit in stored order, and later syncs store them again', async () => {
    const sessionID = session();
    const units = recordedUnits();
    const ids = units.map((unit) => unit.hostId);
    await runtime.mirror.sync(sessionID, units);

    const removed = await runtime.mirror.removeFrom(sessionID, ids[1]!);

    expect(removed).toEqual(ids.slice(1));
    expect((await rows(sessionID)).map((message) => message.id)).toEqual(ids.slice(0, 1));
    const { added, stored } = await runtime.mirror.sync(sessionID, units);
    expect(added.map((message) => message.id)).toEqual(ids.slice(1));
    const times = stored.map(time);
    for (let i = 1; i < times.length; i++) expect(times[i]).toBeGreaterThan(times[i - 1]!);
  });

  it('reverts from the first later unit when the boundary row never became a unit', async () => {
    const sessionID = session();
    const units = recordedUnits();
    const ids = units.map((unit) => unit.hostId);
    await runtime.mirror.sync(sessionID, units);

    // A model-switched row created between the two assistant steps has no message in the hook list.
    const switched = hostId('2625b6b00001');
    expect(ids[1]! < switched && switched < ids[2]!).toBe(true);
    const removed = await runtime.mirror.removeFrom(sessionID, switched);

    expect(removed).toEqual(ids.slice(2));
    expect((await rows(sessionID)).map((message) => message.id).sort()).toEqual(ids.slice(0, 2).sort());
  });

  it('cannot place a queued prompt by id: it needs the first unit at or after the boundary', async () => {
    const sessionID = session();
    const units = recordedUnits();
    const ids = units.map((unit) => unit.hostId);
    // Queued while the first step ran, then delivered after a model switch: it keeps its queue-time
    // id, which sorts before the switch, but OpenCode stored it after the switch.
    const queuedId = hostId('2625b6a10001');
    const switched = hostId('2625b6b00001');
    const [queued] = toUnits([user(queuedId, 'also check the CI config')]).units as [UnitDraft];
    await runtime.mirror.sync(sessionID, units.slice(0, 2));
    await runtime.mirror.sync(sessionID, [...units.slice(0, 2), queued]);

    // Reverting to the switch deletes the queued prompt in OpenCode; id order cannot see that.
    expect(await runtime.mirror.removeFrom(sessionID, switched)).toEqual([]);
    // The revert handler resolves the boundary to the queued prompt while the rows still exist.
    expect(await runtime.mirror.removeFrom(sessionID, queuedId)).toEqual([queuedId]);
    expect((await rows(sessionID)).map((message) => message.id).sort()).toEqual(ids.slice(0, 2).sort());
  });

  it('stamps units stored after a revert past every removed unit', async () => {
    const sessionID = session();
    const units = recordedUnits();
    const ids = units.map((unit) => unit.hostId);
    const future = Date.now() + 3_600_000;
    // The removed units may already be observed, so the OM cursor can sit at their timestamps.
    await runtime.mirror.sync(sessionID, units.slice(0, 1));
    const { added: late } = await runtime.mirror.sync(sessionID, units.slice(1), () => new Date(future));
    const removedLast = Math.max(...late.map(time));

    await runtime.mirror.removeFrom(sessionID, ids[1]!);
    const { added } = await runtime.mirror.sync(sessionID, units);

    expect(added.map((message) => message.id)).toEqual(ids.slice(1));
    expect(time(added[0]!)).toBeGreaterThanOrEqual(removedLast + 2);
  });

  it('removes nothing for an id past every stored unit', async () => {
    const sessionID = session();
    await runtime.mirror.sync(sessionID, recordedUnits());

    expect(await runtime.mirror.removeFrom(sessionID, hostId('ffffffffffff'))).toEqual([]);
    expect(await rows(sessionID)).toHaveLength(3);
  });

  it('clears every unit and the thread, and starts over on the next sync', async () => {
    const sessionID = session();
    const other = session();
    const { units } = toUnits(toolLoop());
    await runtime.mirror.sync(sessionID, units);
    await runtime.mirror.sync(other, toUnits([user('msg_other', 'keep me')]).units);

    await runtime.mirror.clear(sessionID);

    expect(await rows(sessionID)).toEqual([]);
    expect(await runtime.engine(sessionID).getStorage().getThreadById({ threadId: sessionID })).toBeNull();
    expect(await rows(other)).toHaveLength(1);
    const { added } = await runtime.mirror.sync(sessionID, units);
    expect(added).toHaveLength(5);
  });
});

import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parseOptions } from '../config.js';
import { toolLoop, user } from './__fixtures__/hook-messages.js';
import type { MastraDBMessage, RuntimeFactories, Status, UnitDraft } from './contracts.js';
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
});

describe('mirror removeFrom and clear', () => {
  it('removes a unit and every later unit, and later syncs store them again after the rest', async () => {
    const sessionID = session();
    const { units } = toUnits(toolLoop());
    await runtime.mirror.sync(sessionID, units);

    const removed = await runtime.mirror.removeFrom(sessionID, 'msg_03');

    expect(removed).toEqual(['msg_03', 'msg_04', 'msg_05']);
    expect((await rows(sessionID)).map((message) => message.id).sort()).toEqual(['msg_01', 'msg_02']);
    const { added, stored } = await runtime.mirror.sync(sessionID, units);
    expect(added.map((message) => message.id)).toEqual(['msg_03', 'msg_04', 'msg_05']);
    const times = stored.map(time);
    for (let i = 1; i < times.length; i++) expect(times[i]).toBeGreaterThan(times[i - 1]!);
  });

  it('reverts from the first later unit when the boundary row never became a unit', async () => {
    const sessionID = session();
    const { units } = toUnits(toolLoop());
    await runtime.mirror.sync(sessionID, units);

    // A model-switched row created between msg_02 and msg_03 has no message in the hook list.
    const removed = await runtime.mirror.removeFrom(sessionID, 'msg_02x');

    expect(removed).toEqual(['msg_03', 'msg_04', 'msg_05']);
    expect((await rows(sessionID)).map((message) => message.id).sort()).toEqual(['msg_01', 'msg_02']);
  });

  it('stamps units stored after a revert past every removed unit', async () => {
    const sessionID = session();
    const { units } = toUnits(toolLoop());
    const future = Date.now() + 3_600_000;
    // The removed units may already be observed, so the OM cursor can sit at their timestamps.
    await runtime.mirror.sync(sessionID, units.slice(0, 2));
    const { added: late } = await runtime.mirror.sync(sessionID, units.slice(2), () => new Date(future));
    const removedLast = Math.max(...late.map(time));

    await runtime.mirror.removeFrom(sessionID, 'msg_03');
    const { added } = await runtime.mirror.sync(sessionID, units);

    expect(added.map((message) => message.id)).toEqual(['msg_03', 'msg_04', 'msg_05']);
    expect(time(added[0]!)).toBeGreaterThanOrEqual(removedLast + 2);
  });

  it('removes nothing for an id past every stored unit', async () => {
    const sessionID = session();
    await runtime.mirror.sync(sessionID, toUnits([user('msg_01', 'a')]).units);

    expect(await runtime.mirror.removeFrom(sessionID, 'msg_99')).toEqual([]);
    expect(await rows(sessionID)).toHaveLength(1);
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

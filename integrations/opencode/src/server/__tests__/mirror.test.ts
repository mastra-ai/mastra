import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { MastraDBMessage } from '@mastra/core/agent';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { toolLoop, user } from '../../__tests__/__fixtures__/hook-messages.js';
import type { RpcStatus } from '../../rpc.js';
import { compareMessageIds, createMirror } from '../mirror.js';
import { getRuntime } from '../runtime.js';
import type { ProcessRuntime, RuntimeFactories } from '../runtime.js';
import { toUnits } from '../units.js';
import type { UnitDraft } from '../units.js';

// The real runtime and LibSQL file in a throwaway directory; the other factories are inert.
const factories: RuntimeFactories = {
  roleModel: () => () => {
    throw new Error('No model call is expected in mirror tests');
  },
  statusStore: () => ({
    writer: () => ({ custom: async () => {} }),
    set: () => {},
    config: () => {},
    restore: () => {},
    has: () => false,
    republish: () => {},
    get: sessionID => ({ sessionID }) as RpcStatus,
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

const sessionID = 'ses_mirror';
let root: string;
let tests = 0;
let previousHome: string | undefined;
let runtime: ProcessRuntime;

async function start(): Promise<ProcessRuntime> {
  const started = getRuntime(factories);
  await started.ready();
  return started;
}

async function rows(): Promise<MastraDBMessage[]> {
  const { messages } = await runtime
    .engine(sessionID)
    .getStorage()
    .listMessages({ threadId: sessionID, perPage: false });
  return messages;
}

function time(message: MastraDBMessage): number {
  return new Date(message.createdAt).getTime();
}

// Windows keeps the database files locked until the worker exits, so per-test removal tries once.
function removeDirectory(directory: string, retries = 0): void {
  try {
    rmSync(directory, { recursive: true, force: true, maxRetries: retries, retryDelay: 50 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EBUSY' && code !== 'EPERM') throw error;
  }
}

beforeAll(() => {
  previousHome = process.env.XDG_DATA_HOME;
  for (const entry of readdirSync(os.tmpdir())) {
    if (!entry.startsWith('mastra-om-mirror-')) continue;
    const directory = path.join(os.tmpdir(), entry);
    // A recent directory may belong to a run in a parallel worktree that is still using it.
    try {
      if (Date.now() - statSync(directory).mtimeMs < 10 * 60_000) continue;
    } catch {
      continue;
    }
    removeDirectory(directory, 10);
  }
  root = mkdtempSync(path.join(os.tmpdir(), 'mastra-om-mirror-'));
});

beforeEach(async () => {
  tests += 1;
  process.env.XDG_DATA_HOME = path.join(root, String(tests));
  runtime = await start();
});

afterEach(async () => {
  await runtime.dispose();
  removeDirectory(path.join(root, String(tests)));
});

afterAll(() => {
  if (previousHome === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = previousHome;
  removeDirectory(root, 10);
});

describe('mirror', () => {
  it('does not rewrite a stored unit, so markers and seals the engine wrote survive the next sync', async () => {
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

    const { stored, added } = await runtime.mirror.sync(sessionID, units);

    expect(added.map(message => message.id)).toEqual(['msg_05']);
    expect(stored.find(message => message.id === 'msg_04')!.content.parts.map(part => part.type)).toContain(
      'data-om-observation-end',
    );
    expect(stored.find(message => message.id === 'msg_01')!.content.metadata).toMatchObject({
      mastra: { sealed: true },
    });
  });

  it('retries a draft persistence dropped without pushing later timestamps forward', async () => {
    const at = new Date('2026-12-11T10:00:00.000Z');
    // Persistence strips working-memory tool calls, which leaves this unit with no parts.
    const stripped: UnitDraft = {
      hostId: 'msg_02',
      role: 'assistant',
      origin: 'assistant',
      hookIndexes: [1],
      parts: [
        {
          type: 'tool-invocation',
          toolInvocation: {
            state: 'result',
            toolCallId: 'c1',
            toolName: 'updateWorkingMemory',
            args: {},
            result: 'ok',
          },
        },
      ],
    };
    const [first, next] = toUnits([user('msg_01', 'a'), user('msg_03', 'b')]).units as [UnitDraft, UnitDraft];
    await runtime.mirror.sync(sessionID, [first], () => at);
    for (let retry = 0; retry < 3; retry++) {
      expect((await runtime.mirror.sync(sessionID, [first, stripped], () => at)).added).toEqual([]);
    }

    const { added } = await runtime.mirror.sync(sessionID, [first, next], () => at);
    const retried = await runtime.mirror.sync(sessionID, [{ ...stripped, parts: [{ type: 'text', text: 'kept' }] }]);

    expect(time(added[0]!)).toBe(at.getTime() + 2);
    expect(retried.added.map(message => message.id)).toEqual(['msg_02']);
  });

  it('spaces rows seen in the same millisecond at least 2 ms apart, even when the clock goes back', async () => {
    const instant = new Date('2026-12-11T10:00:00.000Z');
    const { units } = toUnits(toolLoop());

    await runtime.mirror.sync(sessionID, units.slice(0, 3), () => instant);
    const { stored } = await runtime.mirror.sync(sessionID, units, () => new Date(instant.getTime() - 60_000));

    const times = stored.map(time);
    expect(times[0]).toBe(instant.getTime());
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(2);
  });

  it('removes units on revert, and stamps units stored again past the removed ones', async () => {
    const { units } = toUnits(toolLoop());
    const ids = units.map(unit => unit.hostId);
    // The OM cursor may already sit at the removed units' timestamps.
    await runtime.mirror.sync(sessionID, units.slice(0, 2));
    const { added: late } = await runtime.mirror.sync(
      sessionID,
      units.slice(2),
      () => new Date(Date.now() + 3_600_000),
    );
    const removedLast = Math.max(...late.map(time));

    await runtime.mirror.remove(sessionID, ids.slice(2));
    expect((await rows()).map(message => message.id).sort()).toEqual(ids.slice(0, 2));
    const { added } = await runtime.mirror.sync(sessionID, units);

    expect(added.map(message => message.id)).toEqual(ids.slice(2));
    expect(time(added[0]!)).toBeGreaterThanOrEqual(removedLast + 2);
  });

  it('stays insert-only and increasing after a restart', async () => {
    const { units } = toUnits(toolLoop());
    const before = await runtime.mirror.sync(sessionID, units.slice(0, 3));
    const lastBefore = time(before.stored.at(-1)!);

    await runtime.dispose();
    runtime = await start();
    const after = await runtime.mirror.sync(sessionID, units, () => new Date(lastBefore - 10_000));

    expect(after.added.map(message => message.id)).toEqual(['msg_04', 'msg_05']);
    expect(time(after.added[0]!)).toBeGreaterThanOrEqual(lastBefore + 2);
  });
});

const fork = 'msg_2625b7418001mqKOcCRv7u4ewo';

it.each([
  ['ids created one after another', ['msg_2625b6877001nIlRC3OzcwYD8D', 'msg_2625b6a060015fKoFOFI8o7O3V']],
  ['fork copies by sequence number', [`${fork}_2`, `${fork}_9`, `${fork}_10`, 'msg_2625b9000001aaaaaaaaaaaaaa']],
  // Not fork copies: the prefix is not an OpenCode ascending id, so they compare as strings.
  ['ids ending in digits after an underscore', ['msg_01', 'msg_note_10', 'msg_note_9']],
])('orders message %s', (_name, ids) => {
  expect([...ids].reverse().sort(compareMessageIds)).toEqual(ids);
});

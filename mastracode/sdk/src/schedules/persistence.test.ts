import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { SchedulesStorage } from '@mastra/core/storage';
import { LibSQLStore } from '@mastra/libsql';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActiveThreadScheduler } from './store.js';

const target = { threadId: 'a', resourceId: 'project' };
const trigger = { kind: 'every' as const, interval: { ms: 300_000, label: '5m' } };
const spec = { trigger, prompt: 'ping' };
let profile: string;
let url: string;
let databases: LibSQLStore[] = [];
let schedulers: ActiveThreadScheduler[] = [];

beforeEach(() => {
  profile = mkdtempSync(join(tmpdir(), 'schedules-'));
  url = `file:${join(profile, 'mastra.db')}`;
  // Leave I/O callbacks real so the database can finish its work.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(new Date(2026, 0, 15, 10, 7, 30));
});
afterEach(async () => {
  vi.useRealTimers();
  for (const scheduler of schedulers.splice(0)) scheduler.stop();
  for (const database of databases.splice(0)) await database.close();
  rmSync(profile, { recursive: true, force: true });
});

/** A separate connection to the same database file, as another window or a restart opens. */
async function openSchedules(): Promise<SchedulesStorage> {
  const database = new LibSQLStore({ id: `schedules-${databases.length}`, url });
  databases.push(database);
  await database.init();
  return (await database.getStore('schedules'))!;
}

async function settle() {
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
}

/** Move the clock a minute at a time, letting database work finish after each step. */
async function advance(ms: number) {
  for (let left = ms; left > 0; left -= 60_000) {
    await vi.advanceTimersByTimeAsync(Math.min(left, 60_000));
    await settle();
  }
}

async function openWindow(
  threadId = 'a',
  assemblePrompt = async () => ({ prompt: 'ping' }),
  projectPath = '/project',
  consentDir = join(profile, 'local'),
  schedules?: SchedulesStorage,
) {
  const deliver = vi.fn(async () => {});
  const scheduler = new ActiveThreadScheduler({
    schedules: schedules ?? (await openSchedules()),
    projectPath,
    consentDir,
    assemblePrompt,
    deliver,
    isSelected: t => t.threadId === threadId && t.resourceId === target.resourceId,
  });
  schedulers.push(scheduler);
  function select(id: string) {
    threadId = id;
    scheduler.activate(id, target.resourceId);
  }
  select(threadId);
  return { scheduler, deliver, select };
}

/** The one stored row, through the partition it was written to. */
async function storedRow() {
  const root = await openSchedules();
  const [due] = await root.listDueSchedules(Number.MAX_SAFE_INTEGER, 10, { tenants: true });
  return { root, row: due!, partition: root.forTenant(due!.tenantId!) };
}

describe('active thread schedules', () => {
  it('only fires on the active thread after restart, without replay', async () => {
    const first = await openWindow();
    const saved = await first.scheduler.create(spec, target);
    first.scheduler.stop();
    const second = await openWindow('b');
    await advance(900_000);
    expect(second.deliver).not.toHaveBeenCalled();
    expect(await second.scheduler.list()).toEqual([]);
    second.select('a');
    expect(await second.scheduler.list()).toMatchObject([{ id: saved.id, trigger, prompt: 'ping' }]);
    await advance(149_999);
    expect(second.deliver).not.toHaveBeenCalled();
    await advance(1);
    expect(second.deliver).toHaveBeenCalledTimes(1);
    second.select('b');
    await advance(300_000);
    expect(second.deliver).toHaveBeenCalledTimes(1);
  });
  it('does not assemble scripts during pending /new or on a different project', async () => {
    const assemble = vi.fn(async () => ({ prompt: 'script output' }));
    const first = await openWindow('a', assemble);
    const file = { mode: 'script' as const, path: '/project/example.sh', displayPath: './example.sh' };
    await first.scheduler.create({ trigger, file, extraPrompt: 'report' }, target);
    first.scheduler.setPending(true);
    const other = await openWindow('a', assemble, '/other');
    expect(await other.scheduler.list()).toEqual([]);
    await advance(150_000);
    expect(assemble).not.toHaveBeenCalled();
    first.scheduler.stop();
    const restored = await openWindow('a', assemble);
    expect(await restored.scheduler.list()).toMatchObject([{ file, extraPrompt: 'report' }]);
    await advance(300_000);
    expect(assemble).toHaveBeenCalledTimes(1);
  });
  it('requires local consent before manual or timed script assembly and leaves claims for authorized windows', async () => {
    const first = await openWindow();
    const file = { mode: 'script' as const, path: '/project/example.sh', displayPath: './example.sh' };
    const saved = await first.scheduler.create({ trigger, file }, target);
    first.scheduler.stop();
    const assemble = vi.fn(async () => ({ prompt: 'inert' }));
    const other = await openWindow('a', assemble, '/project', join(profile, 'other'));
    expect(await other.scheduler.list()).toMatchObject([{ id: saved.id, blockedLocally: true }]);
    expect(await other.scheduler.run(saved.id)).toMatchObject({ status: 'failed' });
    await other.scheduler.pause(saved.id);
    await other.scheduler.resume(saved.id);
    const local = await openWindow();
    await advance(150_000);
    expect(assemble).not.toHaveBeenCalled();
    expect(local.deliver).toHaveBeenCalledTimes(1);
  });
  it('leaves prompt file reads and claims to the profile that created the schedule', async () => {
    const first = await openWindow();
    const file = { mode: 'prompt' as const, path: '/project/check.md', displayPath: './check.md' };
    const saved = await first.scheduler.create({ trigger, file }, target);
    first.scheduler.stop();
    const assemble = vi.fn(async () => ({ prompt: 'inert' }));
    const other = await openWindow('a', assemble, '/project', join(profile, 'other'));
    const manual = await other.scheduler.run(saved.id);
    const local = await openWindow();
    await advance(150_000);
    expect(assemble).not.toHaveBeenCalled();
    expect(manual.status).toBe('failed');
    expect(await other.scheduler.list()).toMatchObject([{ blockedLocally: true }]);
    expect(local.deliver).toHaveBeenCalledTimes(1);
  });
  it('keeps script consent when storage reorders the definition and its nested keys', async () => {
    const first = await openWindow();
    const file = { mode: 'script' as const, path: '/project/example.sh', displayPath: './example.sh' };
    const saved = await first.scheduler.create({ trigger, file }, target);
    first.scheduler.stop();
    const reverseKeys = (value: unknown): unknown =>
      value && typeof value === 'object'
        ? Object.fromEntries(
            Object.entries(value)
              .reverse()
              .map(([key, nested]) => [key, reverseKeys(nested)]),
          )
        : value;
    const { row, partition } = await storedRow();
    await partition.updateSchedule(row.id, { metadata: reverseKeys(row.metadata) as Record<string, unknown> });
    const restored = await openWindow();
    expect((await restored.scheduler.list())[0]!.blockedLocally).toBeUndefined();
    expect((await restored.scheduler.run(saved.id)).status).toBe('fired');
    await advance(150_000);
    expect(restored.deliver).toHaveBeenCalledTimes(2);
  });
  it('does not reuse a local grant for changed script metadata or after local deletion', async () => {
    const assemble = vi.fn(async () => ({ prompt: 'inert' }));
    const { scheduler } = await openWindow('a', assemble);
    const file = { mode: 'script' as const, path: '/project/example.sh', displayPath: './example.sh' };
    const saved = await scheduler.create({ trigger, file }, target);
    const { row, partition } = await storedRow();
    const changed = { ...row.metadata, file: { ...file, path: '/project/changed.sh' } };
    await partition.updateSchedule(row.id, { metadata: changed });
    expect(await scheduler.run(saved.id)).toMatchObject({ status: 'failed' });
    await advance(150_000);
    await scheduler.delete(saved.id);
    await partition.createSchedule(row);
    expect(await scheduler.run(saved.id)).toMatchObject({ status: 'failed' });
    expect(assemble).not.toHaveBeenCalled();
  });
  it('rejects invalid stored cadences and rechecks script eligibility before assembly', async () => {
    const first = await openWindow();
    const saved = await first.scheduler.create(
      { trigger, file: { mode: 'script', path: '/project/missing.unknown', displayPath: 'missing.unknown' } },
      target,
    );
    first.scheduler.stop();
    const assemble = vi.fn(async () => ({ prompt: 'ignored' }));
    const second = await openWindow('a', assemble);
    expect(await second.scheduler.run(saved.id)).toMatchObject({ status: 'failed' });
    expect(assemble).not.toHaveBeenCalled();
    const { row, partition } = await storedRow();
    await partition.updateSchedule(row.id, {
      metadata: { ...row.metadata, trigger: { kind: 'every', interval: { ms: 420_000, label: '7m' } } },
    });
    expect(await second.scheduler.list()).toEqual([]);
  });
  it('drops a pending delivery even if the user switches away and back', async () => {
    const pending = Promise.withResolvers<{ prompt: string }>();
    const first = await openWindow('a', () => pending.promise);
    const saved = await first.scheduler.create(spec, target);
    await advance(150_000);
    expect(first.scheduler.isFiring(saved.id)).toBe(true);
    first.select('b');
    first.select('a');
    pending.resolve({ prompt: 'late' });
    await advance(1);
    expect(first.deliver).not.toHaveBeenCalled();
  });
  it('adopts creations and resumes from a closed peer and claims once across windows', async () => {
    const a = await openWindow(),
      b = await openWindow(),
      creator = await openWindow();
    const saved = await creator.scheduler.create(spec, target);
    creator.scheduler.stop();
    await advance(150_000);
    const count = () => a.deliver.mock.calls.length + b.deliver.mock.calls.length;
    expect(count()).toBe(1);
    await a.scheduler.pause(saved.id);
    await advance(300_000);
    expect(count()).toBe(1);
    const peer = await openWindow();
    expect(await peer.scheduler.list()).toMatchObject([{ status: 'paused' }]);
    await peer.scheduler.resume(saved.id);
    peer.scheduler.stop();
    await advance(300_000);
    expect(count()).toBe(2);
  });
  it.each(['pause', 'resume'] as const)('does not resurrect a deletion on stale %s', async action => {
    const a = await openWindow(),
      b = await openWindow();
    const saved = await a.scheduler.create(spec, target);
    if (action === 'resume') await a.scheduler.pause(saved.id);
    expect(await b.scheduler.list()).toHaveLength(1);
    await a.scheduler.delete(saved.id);
    expect(await b.scheduler[action](saved.id)).toBe(false);
    expect(await (await openWindow()).scheduler.list()).toEqual([]);
  });
  it('stores each thread apart from the schedules the Mastra scheduler fires', async () => {
    const { scheduler } = await openWindow();
    const saved = await scheduler.create(spec, target);
    const { root, row } = await storedRow();
    expect(row).toMatchObject({
      id: saved.id,
      cron: '*/5 * * * *',
      target: { type: 'agent', prompt: 'ping', threadId: 'a', resourceId: 'project' },
    });
    expect(await root.listSchedules()).toEqual([]);
    expect(await root.listDueSchedules(Number.MAX_SAFE_INTEGER, 10, { unscoped: true })).toEqual([]);
  });
  it('removes the schedules of a deleted thread', async () => {
    const { scheduler } = await openWindow();
    await scheduler.create(spec, target);
    await scheduler.deleteThread('b', target.resourceId);
    expect(await scheduler.list()).toHaveLength(1);
    await scheduler.deleteThread('a', target.resourceId);
    expect(await (await openWindow()).scheduler.list()).toEqual([]);
  });
  it("removes a deleted thread's schedules and approvals from every project that shares it", async () => {
    const file = { mode: 'prompt' as const, path: '/project/note.md', displayPath: './note.md' };
    const first = await openWindow('a', undefined, '/project');
    const second = await openWindow('a', undefined, '/other');
    const kept = await openWindow('b', undefined, '/project');
    const saved = await first.scheduler.create({ trigger, file }, target);
    await second.scheduler.create({ trigger, file }, target);
    const other = await kept.scheduler.create({ trigger, file }, { ...target, threadId: 'b' });
    const approvals = () => readdirSync(join(profile, 'local'));
    expect(approvals()).toHaveLength(3);

    // A project sees and changes only its own schedules on the shared thread.
    expect(await second.scheduler.list()).toHaveLength(1);
    expect(await second.scheduler.pause(saved.id)).toBe(false);
    expect(await second.scheduler.delete(saved.id)).toBe(false);
    expect(await second.scheduler.run(saved.id)).toEqual({ status: 'not-found' });
    expect(await first.scheduler.list()).toMatchObject([{ id: saved.id, status: 'active' }]);

    await second.scheduler.deleteThread('a', target.resourceId);
    expect(await first.scheduler.list()).toEqual([]);
    expect(await second.scheduler.list()).toEqual([]);
    expect(approvals()).toHaveLength(1);
    await advance(150_000);
    expect(first.deliver).not.toHaveBeenCalled();
    expect(second.deliver).not.toHaveBeenCalled();
    expect(kept.deliver).toHaveBeenCalledTimes(1);
    expect(await kept.scheduler.list()).toMatchObject([{ id: other.id }]);
  });
  it('keeps schedules for this process only when the store has no per-thread schedules', async () => {
    const unsupported = await openSchedules();
    vi.spyOn(unsupported, 'forTenant').mockImplementation(() => {
      throw new Error('not supported');
    });
    const { scheduler, deliver } = await openWindow('a', undefined, undefined, undefined, unsupported);
    expect(scheduler.persistent).toBe(false);
    await scheduler.create(spec, target);
    await advance(150_000);
    expect(deliver).toHaveBeenCalledTimes(1);
    const restarted = await openWindow();
    expect(restarted.scheduler.persistent).toBe(true);
    expect(await restarted.scheduler.list()).toEqual([]);
  });
  it('delivers each fire once when two processes race for it', { timeout: 60_000 }, async () => {
    vi.useRealTimers();
    const { scheduler } = await openWindow();
    const everyMinute = { kind: 'every' as const, interval: { ms: 60_000, label: '1m' } };
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) {
      ids.push((await scheduler.create({ trigger: everyMinute, prompt: `ping ${i}` }, target)).id);
    }
    const removed = ids.pop()!;
    await scheduler.delete(removed);
    scheduler.stop();

    const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
    const fixture = fileURLToPath(new URL('./__fixtures__/schedule-window.ts', import.meta.url));
    const windows = ['a', 'a', 'b'].map(threadId => {
      // Node's own warnings depend on the environment; stderr should show only schedule errors.
      const env = { ...process.env, NODE_NO_WARNINGS: '1' };
      const child = spawn(process.execPath, ['--import', tsx, fixture, url, join(profile, 'local'), threadId], { env });
      const window = { child, out: '', err: '' };
      child.stdout.on('data', data => (window.out += data));
      child.stderr.on('data', data => (window.err += data));
      return window;
    });
    const fired = (window: { out: string }) => [...window.out.matchAll(/fired (\S+)/g)].map(match => match[1]!);
    try {
      await vi.waitFor(() => windows.forEach(window => expect(window.out, window.err).toContain('ready')), {
        timeout: 30_000,
      });
      // Shift every window's clock so all the schedules come due together in two seconds.
      const now = Date.now();
      const offset = Math.ceil(now / 60_000) * 60_000 + 60_000 - 2_000 - now;
      for (const { child } of windows) child.stdin.write(String(offset));
      await vi.waitFor(() => expect(windows.flatMap(fired).length).toBeGreaterThanOrEqual(ids.length), {
        timeout: 15_000,
      });
      // Leave time for a second delivery of the same fire to show up.
      await new Promise(resolve => setTimeout(resolve, 1_000));
      expect(windows.flatMap(fired).sort()).toEqual([...ids].sort());
      expect(fired(windows[2]!)).toEqual([]);
      expect(windows.map(window => window.err)).toEqual(['', '', '']);
    } finally {
      for (const { child } of windows) child.kill();
    }
  });
});

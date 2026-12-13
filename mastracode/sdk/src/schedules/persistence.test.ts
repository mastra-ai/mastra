import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryStore } from '@mastra/core/storage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActiveThreadScheduler } from './store.js';

const target = { threadId: 'a', resourceId: 'project' };
const trigger = { kind: 'every' as const, interval: { ms: 300_000, label: '5m' } };
const spec = { trigger, prompt: 'ping' };
const memory = (await new InMemoryStore().getStore('memory'))!;
let profile: string;
beforeEach(async () => {
  profile = mkdtempSync(join(tmpdir(), 'schedule-consent-'));
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 0, 15, 10, 7, 30));
  for (const id of ['a', 'b'])
    await memory.saveThread({
      thread: {
        id,
        resourceId: target.resourceId,
        title: id,
        metadata: { keep: true },
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(profile, { recursive: true, force: true });
});

function openWindow(
  threadId = 'a',
  assemblePrompt = async () => ({ prompt: 'ping' }),
  projectPath = '/project',
  consentDir = join(profile, 'local'),
) {
  const deliver = vi.fn(async () => {});
  const scheduler = new ActiveThreadScheduler({
    memory,
    projectPath,
    consentDir,
    assemblePrompt,
    deliver,
    isSelected: t => t.threadId === threadId && t.resourceId === target.resourceId,
  });
  function select(id: string) {
    threadId = id;
    scheduler.activate(id, target.resourceId);
  }
  select(threadId);
  return { scheduler, deliver, select };
}

describe('active thread schedules', () => {
  it('only fires on the active thread after restart, without replay', async () => {
    const first = openWindow();
    const saved = await first.scheduler.create(spec, target);
    first.scheduler.stop();
    const second = openWindow('b');
    await vi.advanceTimersByTimeAsync(900_000);
    expect(second.deliver).not.toHaveBeenCalled();
    expect(await second.scheduler.list()).toEqual([]);
    second.select('a');
    expect(await second.scheduler.list()).toMatchObject([{ id: saved.id, trigger, prompt: 'ping' }]);
    await vi.advanceTimersByTimeAsync(149_999);
    expect(second.deliver).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(second.deliver).toHaveBeenCalledTimes(1);
    second.select('b');
    await vi.advanceTimersByTimeAsync(300_000);
    expect(second.deliver).toHaveBeenCalledTimes(1);
  });
  it('does not assemble scripts during pending /new or on a different project', async () => {
    const assemble = vi.fn(async () => ({ prompt: 'script output' }));
    const first = openWindow('a', assemble);
    const file = { mode: 'script' as const, path: '/project/example.sh', displayPath: './example.sh' };
    await first.scheduler.create({ trigger, file, extraPrompt: 'report' }, target);
    first.scheduler.setPending(true);
    const other = openWindow('a', assemble, '/other');
    expect(await other.scheduler.list()).toEqual([]);
    await vi.advanceTimersByTimeAsync(150_000);
    expect(assemble).not.toHaveBeenCalled();
    first.scheduler.stop();
    const restored = openWindow('a', assemble);
    expect(await restored.scheduler.list()).toMatchObject([{ file, extraPrompt: 'report' }]);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(assemble).toHaveBeenCalledTimes(1);
  });
  it('requires local consent before manual or timed script assembly and leaves claims for authorized windows', async () => {
    const first = openWindow();
    const file = { mode: 'script' as const, path: '/project/example.sh', displayPath: './example.sh' };
    const saved = await first.scheduler.create({ trigger, file }, target);
    first.scheduler.stop();
    const assemble = vi.fn(async () => ({ prompt: 'inert' }));
    const other = openWindow('a', assemble, '/project', join(profile, 'other'));
    expect(await other.scheduler.list()).toMatchObject([{ id: saved.id, blockedLocally: true }]);
    expect(await other.scheduler.run(saved.id)).toMatchObject({ status: 'failed' });
    await other.scheduler.pause(saved.id);
    await other.scheduler.resume(saved.id);
    const local = openWindow();
    await vi.advanceTimersByTimeAsync(150_000);
    expect(assemble).not.toHaveBeenCalled();
    expect(local.deliver).toHaveBeenCalledTimes(1);
  });
  it('leaves prompt file reads and claims to the profile that created the schedule', async () => {
    const first = openWindow();
    const file = { mode: 'prompt' as const, path: '/project/check.md', displayPath: './check.md' };
    const saved = await first.scheduler.create({ trigger, file }, target);
    first.scheduler.stop();
    const assemble = vi.fn(async () => ({ prompt: 'inert' }));
    const other = openWindow('a', assemble, '/project', join(profile, 'other'));
    const manual = await other.scheduler.run(saved.id);
    const local = openWindow();
    await vi.advanceTimersByTimeAsync(150_000);
    expect(assemble).not.toHaveBeenCalled();
    expect(manual.status).toBe('failed');
    expect(await other.scheduler.list()).toMatchObject([{ blockedLocally: true }]);
    expect(local.deliver).toHaveBeenCalledTimes(1);
  });
  it('keeps script consent when storage reorders the definition and its nested keys', async () => {
    const first = openWindow();
    const file = { mode: 'script' as const, path: '/project/example.sh', displayPath: './example.sh' };
    const saved = await first.scheduler.create({ trigger, file }, target);
    first.scheduler.stop();
    const reverseKeys = <T extends object>(value: T) => Object.fromEntries(Object.entries(value).reverse());
    const reordered = reverseKeys({
      ...saved,
      projectPath: '/project',
      file: reverseKeys(file),
      trigger: reverseKeys({ ...trigger, interval: reverseKeys(trigger.interval) }),
    });
    await memory.updateThreadMetadata({
      id: 'a',
      resourceId: target.resourceId,
      update: () => ({ mastraCodeSchedules: [reordered] }),
    });
    const restored = openWindow();
    expect((await restored.scheduler.list())[0].blockedLocally).toBeUndefined();
    expect((await restored.scheduler.run(saved.id)).status).toBe('fired');
    await vi.advanceTimersByTimeAsync(150_000);
    expect(restored.deliver).toHaveBeenCalledTimes(2);
  });
  it('does not reuse a local grant for changed script metadata or after local deletion', async () => {
    const assemble = vi.fn(async () => ({ prompt: 'inert' }));
    const { scheduler } = openWindow('a', assemble);
    const file = { mode: 'script' as const, path: '/project/example.sh', displayPath: './example.sh' };
    const saved = await scheduler.create({ trigger, file }, target);
    const replace = (path: string) =>
      memory.updateThreadMetadata({
        id: 'a',
        resourceId: target.resourceId,
        update: () => ({ mastraCodeSchedules: [{ ...saved, projectPath: '/project', file: { ...file, path } }] }),
      });
    await replace('/project/changed.sh');
    expect(await scheduler.run(saved.id)).toMatchObject({ status: 'failed' });
    await vi.advanceTimersByTimeAsync(150_000);
    await scheduler.delete(saved.id);
    await replace(file.path);
    expect(await scheduler.run(saved.id)).toMatchObject({ status: 'failed' });
    expect(assemble).not.toHaveBeenCalled();
  });
  it('rejects invalid stored cadences and rechecks script eligibility before assembly', async () => {
    const first = openWindow();
    const saved = await first.scheduler.create(
      { trigger, file: { mode: 'script', path: '/project/missing.unknown', displayPath: 'missing.unknown' } },
      target,
    );
    first.scheduler.stop();
    const assemble = vi.fn(async () => ({ prompt: 'ignored' }));
    const second = openWindow('a', assemble);
    expect(await second.scheduler.run(saved.id)).toMatchObject({ status: 'failed' });
    expect(assemble).not.toHaveBeenCalled();
    await memory.updateThreadMetadata({
      id: 'a',
      resourceId: target.resourceId,
      update: () => ({
        mastraCodeSchedules: [
          { ...saved, projectPath: '/project', trigger: { kind: 'every', interval: { ms: 420000, label: '7m' } } },
        ],
      }),
    });
    expect(await second.scheduler.list()).toEqual([]);
  });
  it('drops a pending delivery even if the user switches away and back', async () => {
    const pending = Promise.withResolvers<{ prompt: string }>();
    const first = openWindow('a', () => pending.promise);
    const saved = await first.scheduler.create(spec, target);
    await vi.advanceTimersByTimeAsync(150_000);
    expect(first.scheduler.isFiring(saved.id)).toBe(true);
    first.select('b');
    first.select('a');
    pending.resolve({ prompt: 'late' });
    await vi.advanceTimersByTimeAsync(1);
    expect(first.deliver).not.toHaveBeenCalled();
  });
  it('adopts creations and resumes from a closed peer and claims once across windows', async () => {
    const a = openWindow(),
      b = openWindow(),
      creator = openWindow();
    const saved = await creator.scheduler.create(spec, target);
    creator.scheduler.stop();
    await vi.advanceTimersByTimeAsync(150_000);
    const count = () => a.deliver.mock.calls.length + b.deliver.mock.calls.length;
    expect(count()).toBe(1);
    await a.scheduler.pause(saved.id);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(count()).toBe(1);
    const peer = openWindow();
    expect(await peer.scheduler.list()).toMatchObject([{ status: 'paused' }]);
    await peer.scheduler.resume(saved.id);
    peer.scheduler.stop();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(count()).toBe(2);
    expect((await memory.getThreadById({ threadId: 'a' }))?.metadata).toMatchObject({ keep: true });
  });
  it.each(['pause', 'resume'] as const)('does not resurrect a deletion on stale %s', async action => {
    const a = openWindow(),
      b = openWindow();
    const saved = await a.scheduler.create(spec, target);
    if (action === 'resume') await a.scheduler.pause(saved.id);
    expect(await b.scheduler.list()).toHaveLength(1);
    await a.scheduler.delete(saved.id);
    expect(await b.scheduler[action](saved.id)).toBe(false);
    expect(await openWindow().scheduler.list()).toEqual([]);
  });
});

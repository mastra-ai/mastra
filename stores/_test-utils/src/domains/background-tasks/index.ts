import type { BackgroundTask } from '@mastra/core/background-tasks';
import type { BackgroundTasksStorage, MastraStorage } from '@mastra/core/storage';
import { beforeAll, beforeEach, describe, it, expect } from 'vitest';
import { createSampleTask } from './data';

export interface BackgroundTasksTestOptions {
  storage: MastraStorage;
}

export function createBackgroundTasksTests({ storage }: BackgroundTasksTestOptions) {
  let bgStorage: BackgroundTasksStorage;

  beforeAll(async () => {
    const store = await storage.getStore('backgroundTasks');
    if (!store) {
      // Domain is optional — skip if not available
      return;
    }
    bgStorage = store;
  });

  describe('Background Tasks', () => {
    beforeEach(async () => {
      if (!bgStorage) return;
      await bgStorage.dangerouslyClearAll();
    });

    describe('createTask + getTask', () => {
      it('creates and retrieves a task', async () => {
        if (!bgStorage) return;
        const task = createSampleTask();
        await bgStorage.createTask(task);

        const result = await bgStorage.getTask(task.id);
        expect(result).toBeDefined();
        expect(result!.id).toBe(task.id);
        expect(result!.toolName).toBe('test-tool');
        expect(result!.toolCallId).toBe(task.toolCallId);
        expect(result!.agentId).toBe('agent-1');
        expect(result!.status).toBe('pending');
        expect(result!.args).toEqual({ query: 'test' });
        expect(result!.retryCount).toBe(0);
        expect(result!.maxRetries).toBe(0);
        expect(result!.timeoutMs).toBe(300_000);
        expect(result!.createdAt).toBeInstanceOf(Date);
      });

      it('returns null for non-existent task', async () => {
        if (!bgStorage) return;
        const result = await bgStorage.getTask('non-existent');
        expect(result).toBeNull();
      });

      it('stores and retrieves result as JSON', async () => {
        if (!bgStorage) return;
        const task = createSampleTask({
          status: 'completed',
          result: { summary: 'hello', data: [1, 2, 3] },
          completedAt: new Date(),
        });
        await bgStorage.createTask(task);

        const result = await bgStorage.getTask(task.id);
        expect(result!.result).toEqual({ summary: 'hello', data: [1, 2, 3] });
      });

      it('stores and retrieves error as JSON', async () => {
        if (!bgStorage) return;
        const task = createSampleTask({
          status: 'failed',
          error: { message: 'Something broke', stack: 'at line 1' },
          completedAt: new Date(),
        });
        await bgStorage.createTask(task);

        const result = await bgStorage.getTask(task.id);
        expect(result!.error).toEqual({ message: 'Something broke', stack: 'at line 1' });
      });

      it('handles nullable fields', async () => {
        if (!bgStorage) return;
        const task = createSampleTask({ threadId: undefined, resourceId: undefined });
        await bgStorage.createTask(task);

        const result = await bgStorage.getTask(task.id);
        expect(result!.threadId).toBeUndefined();
        expect(result!.resourceId).toBeUndefined();
      });
    });

    describe('updateTask', () => {
      it('updates status and timestamps', async () => {
        if (!bgStorage) return;
        const task = createSampleTask();
        await bgStorage.createTask(task);

        await bgStorage.updateTask(task.id, { status: 'running', startedAt: new Date() });

        const result = await bgStorage.getTask(task.id);
        expect(result!.status).toBe('running');
        expect(result!.startedAt).toBeInstanceOf(Date);
      });

      it('updates result on completion', async () => {
        if (!bgStorage) return;
        const task = createSampleTask();
        await bgStorage.createTask(task);

        await bgStorage.updateTask(task.id, {
          status: 'completed',
          result: { data: 'done' },
          completedAt: new Date(),
        });

        const result = await bgStorage.getTask(task.id);
        expect(result!.status).toBe('completed');
        expect(result!.result).toEqual({ data: 'done' });
        expect(result!.completedAt).toBeInstanceOf(Date);
      });

      it('updates retry count', async () => {
        if (!bgStorage) return;
        const task = createSampleTask({ maxRetries: 3 });
        await bgStorage.createTask(task);

        await bgStorage.updateTask(task.id, { retryCount: 2 });

        const result = await bgStorage.getTask(task.id);
        expect(result!.retryCount).toBe(2);
      });

      it('reads a row without delivery counts as unset', async () => {
        if (!bgStorage) return;
        const task = createSampleTask();
        await bgStorage.createTask(task);

        const result = await bgStorage.getTask(task.id);
        expect(result!.deliveryAttempts).toBeUndefined();
        expect(result!.maxDeliveryAttempts).toBeUndefined();
      });

      it('stores delivery counts separately from retry counts', async () => {
        if (!bgStorage) return;
        const task = createSampleTask({ maxRetries: 3, deliveryAttempts: 1, maxDeliveryAttempts: 5 });
        await bgStorage.createTask(task);

        await bgStorage.updateTask(task.id, { deliveryAttempts: 4 });
        const crashed = await bgStorage.getTask(task.id);
        expect(crashed!.deliveryAttempts).toBe(4);
        expect(crashed!.maxDeliveryAttempts).toBe(5);
        expect(crashed!.retryCount).toBe(0);

        await bgStorage.updateTask(task.id, { retryCount: 1, deliveryAttempts: 1 });
        const retried = await bgStorage.getTask(task.id);
        expect(retried!.retryCount).toBe(1);
        expect(retried!.deliveryAttempts).toBe(1);
        expect(retried!.maxDeliveryAttempts).toBe(5);
      });

      it('updates and clears the delivery cap', async () => {
        if (!bgStorage) return;
        const task = createSampleTask({ deliveryAttempts: 1, maxDeliveryAttempts: 5 });
        await bgStorage.createTask(task);

        await bgStorage.updateTask(task.id, { maxDeliveryAttempts: 2 });
        expect((await bgStorage.getTask(task.id))!.maxDeliveryAttempts).toBe(2);

        await bgStorage.updateTask(task.id, { deliveryAttempts: undefined, maxDeliveryAttempts: undefined });
        const legacy = await bgStorage.getTask(task.id);
        expect(legacy!.deliveryAttempts).toBeUndefined();
        expect(legacy!.maxDeliveryAttempts).toBeUndefined();
      });

      it('clears error on retry', async () => {
        if (!bgStorage) return;
        const task = createSampleTask({
          status: 'failed',
          error: { message: 'temp error' },
        });
        await bgStorage.createTask(task);

        await bgStorage.updateTask(task.id, { status: 'pending', error: undefined });

        const result = await bgStorage.getTask(task.id);
        expect(result!.status).toBe('pending');
        expect(result!.error).toBeUndefined();
      });

      it('persists suspendPayload and suspendedAt on suspend and clears them on resume', async () => {
        if (!bgStorage) return;
        const task = createSampleTask({ status: 'running', startedAt: new Date() });
        await bgStorage.createTask(task);

        const suspendPayload = { awaiting: 'analyst-approval', topic: 'solana' };
        const suspendedAt = new Date();
        await bgStorage.updateTask(task.id, {
          status: 'suspended',
          suspendPayload,
          suspendedAt,
        });

        const suspended = await bgStorage.getTask(task.id);
        expect(suspended!.status).toBe('suspended');
        expect(suspended!.suspendPayload).toEqual(suspendPayload);
        expect(suspended!.suspendedAt?.getTime()).toBe(suspendedAt.getTime());

        // On resume the manager clears suspendPayload + suspendedAt and flips status back.
        await bgStorage.updateTask(task.id, {
          status: 'running',
          suspendPayload: undefined,
          suspendedAt: undefined,
        });

        const resumed = await bgStorage.getTask(task.id);
        expect(resumed!.status).toBe('running');
        expect(resumed!.suspendPayload).toBeUndefined();
        expect(resumed!.suspendedAt).toBeUndefined();
      });
    });

    // Regression coverage for #31613. `result`, `error`, `suspendPayload` and
    // `metadata` are JSON columns, but the JSON value written into them can be
    // any JSON value — including plain strings, JSON-looking strings, numbers
    // and booleans. Stores that only serialized objects, or that tested the
    // value for truthiness instead of for `undefined`, either rejected those
    // writes (`invalid input syntax for type json`) or read them back as a
    // different type or as null. Whatever is written must come back unchanged.
    describe('scalar JSON values', () => {
      const scalarCases: [label: string, value: unknown][] = [
        ['plain-string', 'task finished'],
        ['empty-string', ''],
        ['JSON-looking number string', '42'],
        ['JSON-looking object string', '{"nested":"text"}'],
        ['JSON-looking array string', '[1,2,3]'],
        ['JSON-looking boolean string', 'true'],
        ['JSON-looking null string', 'null'],
        ['number', 42],
        ['zero', 0],
        ['boolean-true', true],
        ['boolean-false', false],
        ['whitespace-only string', '   '],
        ['quote-only string', '"'],
        ['multiline string', 'line1\nline2'],
        ['unicode string', 'héllo — 🎉'],
        ['space-padded numeric string', ' 42 '],
        ['leading-zero numeric string', '007'],
        ['negative number', -7],
        ['float number', 3.25],
        ['long numeric string', '9007199254740993'],
      ];

      function expectJsonScalar(actual: unknown, expected: unknown, write: string) {
        expect(typeof actual, `${write} changed the JSON value type`).toBe(typeof expected);
        expect(actual, `${write} changed the JSON value`).toEqual(expected);
      }

      for (const [label, value] of scalarCases) {
        it(`round-trips a ${label} result through createTask and updateTask`, async () => {
          if (!bgStorage) return;

          const created = createSampleTask({
            status: 'completed',
            result: value,
            completedAt: new Date(),
          });
          await bgStorage.createTask(created);
          expectJsonScalar((await bgStorage.getTask(created.id))!.result, value, 'createTask');

          const updated = createSampleTask();
          await bgStorage.createTask(updated);
          await bgStorage.updateTask(updated.id, { result: value });
          expectJsonScalar((await bgStorage.getTask(updated.id))!.result, value, 'updateTask');
        });
      }

      it('round-trips a falsy scalar suspendPayload through createTask', async () => {
        if (!bgStorage) return;
        const task = createSampleTask({
          status: 'suspended',
          suspendPayload: 0,
          suspendedAt: new Date(),
        });
        await bgStorage.createTask(task);

        expectJsonScalar((await bgStorage.getTask(task.id))!.suspendPayload, 0, 'createTask');
      });

      it('round-trips a JSON-looking string suspendPayload through updateTask', async () => {
        if (!bgStorage) return;
        const task = createSampleTask({ status: 'running', startedAt: new Date() });
        await bgStorage.createTask(task);

        const suspendPayload = '{"awaiting":"analyst-approval"}';
        await bgStorage.updateTask(task.id, {
          status: 'suspended',
          suspendPayload,
          suspendedAt: new Date(),
        });

        expectJsonScalar((await bgStorage.getTask(task.id))!.suspendPayload, suspendPayload, 'updateTask');
      });

      it('round-trips a scalar error value', async () => {
        if (!bgStorage) return;
        // A scalar is not a valid `error` shape, but the column is JSON and
        // non-conforming or legacy writers can put one there, so the storage
        // layer must preserve it rather than reject, reshape or coerce it.
        const error = 'tool crashed' as unknown as BackgroundTask['error'];
        const task = createSampleTask({ status: 'failed', error, completedAt: new Date() });
        await bgStorage.createTask(task);
        expectJsonScalar((await bgStorage.getTask(task.id))!.error, 'tool crashed', 'createTask');

        await bgStorage.updateTask(task.id, { error });
        expectJsonScalar((await bgStorage.getTask(task.id))!.error, 'tool crashed', 'updateTask');
      });

      it('preserves scalar values nested in metadata', async () => {
        if (!bgStorage) return;
        const metadata = { note: '42', retries: 0, flagged: false, nested: { text: '[1,2,3]' } };
        const task = createSampleTask({ metadata });
        await bgStorage.createTask(task);

        const stored = await bgStorage.getTask(task.id);
        expect(stored!.metadata).toEqual(metadata);
      });

      it('leaves result unset when it is omitted on create', async () => {
        if (!bgStorage) return;
        const task = createSampleTask();
        await bgStorage.createTask(task);

        const stored = await bgStorage.getTask(task.id);
        // Stores differ on whether a cleared JSON column reads back as null or
        // undefined; both mean unset, the string 'null' does not.
        expect(stored!.result ?? null).toBeNull();
      });

      it('clears a scalar result with undefined without persisting the string "undefined"', async () => {
        if (!bgStorage) return;
        const task = createSampleTask({ status: 'completed', result: 'done', completedAt: new Date() });
        await bgStorage.createTask(task);

        await bgStorage.updateTask(task.id, { result: undefined });

        const stored = await bgStorage.getTask(task.id);
        expect(stored!.result ?? null).toBeNull();
      });

      it('round-trips the completion string reported on the issue', async () => {
        if (!bgStorage) return;
        const task = createSampleTask({ status: 'running', startedAt: new Date() });
        await bgStorage.createTask(task);

        await bgStorage.updateTask(task.id, {
          status: 'completed',
          result: 'Background task completed successfully.',
          completedAt: new Date(),
        });

        const completed = await bgStorage.getTask(task.id);
        expect(completed!.status).toBe('completed');
        expect(completed!.result).toBe('Background task completed successfully.');
      });
    });

    describe('listTasks', () => {
      it('lists all tasks', async () => {
        if (!bgStorage) return;
        await bgStorage.createTask(createSampleTask());
        await bgStorage.createTask(createSampleTask());
        await bgStorage.createTask(createSampleTask());

        const { tasks, total } = await bgStorage.listTasks({});
        expect(tasks.length).toBe(3);
        expect(total).toBe(3);
      });

      it('filters by status', async () => {
        if (!bgStorage) return;
        await bgStorage.createTask(createSampleTask({ status: 'pending' }));
        await bgStorage.createTask(createSampleTask({ status: 'running', startedAt: new Date() }));
        await bgStorage.createTask(createSampleTask({ status: 'completed', completedAt: new Date() }));

        const { tasks: pending } = await bgStorage.listTasks({ status: 'pending' });
        expect(pending.length).toBe(1);

        const { tasks: multiple } = await bgStorage.listTasks({ status: ['pending', 'running'] });
        expect(multiple.length).toBe(2);
      });

      it('filters by agentId', async () => {
        if (!bgStorage) return;
        await bgStorage.createTask(createSampleTask({ agentId: 'a1' }));
        await bgStorage.createTask(createSampleTask({ agentId: 'a2' }));

        const { tasks } = await bgStorage.listTasks({ agentId: 'a1' });
        expect(tasks.length).toBe(1);
        expect(tasks[0]!.agentId).toBe('a1');
      });

      it('filters by threadId', async () => {
        if (!bgStorage) return;
        await bgStorage.createTask(createSampleTask({ threadId: 't1' }));
        await bgStorage.createTask(createSampleTask({ threadId: 't2' }));

        const { tasks } = await bgStorage.listTasks({ threadId: 't1' });
        expect(tasks.length).toBe(1);
      });

      it('filters by toolName', async () => {
        if (!bgStorage) return;
        await bgStorage.createTask(createSampleTask({ toolName: 'research' }));
        await bgStorage.createTask(createSampleTask({ toolName: 'lookup' }));

        const { tasks } = await bgStorage.listTasks({ toolName: 'research' });
        expect(tasks.length).toBe(1);
      });

      it('filters by toolCallId', async () => {
        if (!bgStorage) return;
        const target = createSampleTask({ toolCallId: 'call-target' });
        await bgStorage.createTask(target);
        await bgStorage.createTask(createSampleTask({ toolCallId: 'call-other' }));

        const { tasks } = await bgStorage.listTasks({ toolCallId: 'call-target' });
        expect(tasks.length).toBe(1);
        expect(tasks[0]!.id).toBe(target.id);
      });

      it('orders by createdAt ascending by default', async () => {
        if (!bgStorage) return;
        const t1 = new Date('2024-01-01');
        const t2 = new Date('2024-01-02');
        const t3 = new Date('2024-01-03');

        await bgStorage.createTask(createSampleTask({ id: '3', createdAt: t3 }));
        await bgStorage.createTask(createSampleTask({ id: '1', createdAt: t1 }));
        await bgStorage.createTask(createSampleTask({ id: '2', createdAt: t2 }));

        const { tasks } = await bgStorage.listTasks({});
        expect(tasks.map(t => t.id)).toEqual(['1', '2', '3']);
      });

      it('supports descending order', async () => {
        if (!bgStorage) return;
        const t1 = new Date('2024-01-01');
        const t2 = new Date('2024-01-02');

        await bgStorage.createTask(createSampleTask({ id: '1', createdAt: t1 }));
        await bgStorage.createTask(createSampleTask({ id: '2', createdAt: t2 }));

        const { tasks } = await bgStorage.listTasks({ orderDirection: 'desc' });
        expect(tasks.map(t => t.id)).toEqual(['2', '1']);
      });

      it('supports page and perPage', async () => {
        if (!bgStorage) return;
        for (let i = 0; i < 5; i++) {
          await bgStorage.createTask(createSampleTask({ id: `${i}`, createdAt: new Date(2024, 0, i + 1) }));
        }

        const { tasks: page0, total } = await bgStorage.listTasks({ page: 0, perPage: 2 });
        expect(page0.length).toBe(2);
        expect(total).toBe(5);
        expect(page0[0]!.id).toBe('0');
        expect(page0[1]!.id).toBe('1');

        const { tasks: page1 } = await bgStorage.listTasks({ page: 1, perPage: 2 });
        expect(page1.length).toBe(2);
        expect(page1[0]!.id).toBe('2');
        expect(page1[1]!.id).toBe('3');
      });
    });

    describe('deleteTask', () => {
      it('deletes a single task synchronously', async () => {
        if (!bgStorage) return;
        const task = createSampleTask({ id: 'delete-one' });
        await bgStorage.createTask(task);

        await bgStorage.deleteTask(task.id);

        expect(await bgStorage.getTask(task.id)).toBeNull();
      });
    });

    describe('deleteTasks', () => {
      it('deletes tasks matching status filter', async () => {
        if (!bgStorage) return;
        await bgStorage.createTask(createSampleTask({ status: 'completed', completedAt: new Date() }));
        await bgStorage.createTask(createSampleTask({ status: 'completed', completedAt: new Date() }));
        await bgStorage.createTask(createSampleTask({ status: 'running', startedAt: new Date() }));

        await bgStorage.deleteTasks({ status: 'completed' });

        const { total } = await bgStorage.listTasks({});
        expect(total).toBe(1);
      });

      it('deletes with multiple status filter', async () => {
        if (!bgStorage) return;
        await bgStorage.createTask(createSampleTask({ status: 'completed', completedAt: new Date() }));
        await bgStorage.createTask(createSampleTask({ status: 'failed', completedAt: new Date() }));
        await bgStorage.createTask(createSampleTask({ status: 'pending' }));

        await bgStorage.deleteTasks({ status: ['completed', 'failed'] });

        const { total } = await bgStorage.listTasks({});
        expect(total).toBe(1);
      });
    });

    describe('getRunningCount', () => {
      it('counts running tasks', async () => {
        if (!bgStorage) return;
        await bgStorage.createTask(createSampleTask({ status: 'running', startedAt: new Date() }));
        await bgStorage.createTask(createSampleTask({ status: 'running', startedAt: new Date() }));
        await bgStorage.createTask(createSampleTask({ status: 'pending' }));

        const count = await bgStorage.getRunningCount();
        expect(count).toBe(2);
      });

      it('returns 0 when no running tasks', async () => {
        if (!bgStorage) return;
        await bgStorage.createTask(createSampleTask({ status: 'pending' }));

        const count = await bgStorage.getRunningCount();
        expect(count).toBe(0);
      });
    });

    describe('getRunningCountByAgent', () => {
      it('counts running tasks for specific agent', async () => {
        if (!bgStorage) return;
        await bgStorage.createTask(createSampleTask({ status: 'running', agentId: 'a1', startedAt: new Date() }));
        await bgStorage.createTask(createSampleTask({ status: 'running', agentId: 'a1', startedAt: new Date() }));
        await bgStorage.createTask(createSampleTask({ status: 'running', agentId: 'a2', startedAt: new Date() }));

        expect(await bgStorage.getRunningCountByAgent('a1')).toBe(2);
        expect(await bgStorage.getRunningCountByAgent('a2')).toBe(1);
        expect(await bgStorage.getRunningCountByAgent('a3')).toBe(0);
      });
    });

    describe('expiry and metadata', () => {
      const HOUR = 60 * 60 * 1000;
      const asTime = (value: Date | undefined) => {
        const reader = value as unknown;
        return (reader instanceof Date ? reader : new Date(reader as string)).getTime();
      };
      const ids = async (filter: Parameters<BackgroundTasksStorage['listTasks']>[0]) =>
        (await bgStorage.listTasks(filter)).tasks.map(t => t.id).sort();

      it('round-trips expiresAt and nested metadata', async () => {
        if (!bgStorage) return;
        const expiresAt = new Date(Date.now() + 24 * HOUR);
        const metadata = { ttlMs: 86_400_000, resumeSchema: { type: 'object', required: ['a'] }, tags: ['x', 1] };
        const task = createSampleTask({ expiresAt, metadata });
        await bgStorage.createTask(task);

        const result = await bgStorage.getTask(task.id);
        expect(Math.abs(asTime(result!.expiresAt) - expiresAt.getTime())).toBeLessThan(5_000);
        expect(result!.metadata).toEqual(metadata);
      });

      it('stores neither field when absent', async () => {
        if (!bgStorage) return;
        const task = createSampleTask();
        await bgStorage.createTask(task);

        const result = await bgStorage.getTask(task.id);
        expect(result!.expiresAt ?? null).toBeNull();
        expect(result!.metadata ?? null).toBeNull();
      });

      it('sets and clears both fields with updateTask', async () => {
        if (!bgStorage) return;
        const task = createSampleTask();
        await bgStorage.createTask(task);

        const expiresAt = new Date(Date.now() + HOUR);
        await bgStorage.updateTask(task.id, { expiresAt, metadata: { step: 2 } });
        let result = await bgStorage.getTask(task.id);
        expect(Math.abs(asTime(result!.expiresAt) - expiresAt.getTime())).toBeLessThan(5_000);
        expect(result!.metadata).toEqual({ step: 2 });

        await bgStorage.updateTask(task.id, { expiresAt: undefined, metadata: undefined });
        result = await bgStorage.getTask(task.id);
        expect(result!.expiresAt ?? null).toBeNull();
        expect(result!.metadata ?? null).toBeNull();
      });

      it('filters listTasks by hasExpiresAt and an expiresAt range', async () => {
        if (!bgStorage) return;
        const now = Date.now();
        const soon = createSampleTask({ expiresAt: new Date(now + HOUR) });
        const later = createSampleTask({ expiresAt: new Date(now + 48 * HOUR) });
        const none = createSampleTask();
        for (const t of [soon, later, none]) await bgStorage.createTask(t);

        expect(await ids({ hasExpiresAt: true })).toEqual([soon.id, later.id].sort());
        expect(await ids({ hasExpiresAt: false })).toEqual([none.id]);
        expect(await ids({ dateFilterBy: 'expiresAt', toDate: new Date(now + 24 * HOUR) })).toEqual([soon.id]);
        expect(await ids({ dateFilterBy: 'expiresAt', fromDate: new Date(now + 24 * HOUR) })).toEqual([later.id]);
      });

      it('deleteTasks removes only terminal rows whose expiresAt has passed', async () => {
        if (!bgStorage) return;
        const now = Date.now();
        const expired = createSampleTask({
          status: 'completed',
          completedAt: new Date(now - HOUR),
          expiresAt: new Date(now - HOUR),
        });
        const live = createSampleTask({
          status: 'completed',
          completedAt: new Date(now - HOUR),
          expiresAt: new Date(now + HOUR),
        });
        const suspended = createSampleTask({ status: 'suspended', expiresAt: new Date(now - HOUR) });
        const noExpiry = createSampleTask({ status: 'completed', completedAt: new Date(now - HOUR) });
        for (const t of [expired, live, suspended, noExpiry]) await bgStorage.createTask(t);

        await bgStorage.deleteTasks({
          status: ['completed', 'failed', 'cancelled', 'timed_out'],
          dateFilterBy: 'expiresAt',
          toDate: new Date(now),
        });

        expect(await ids({})).toEqual([live.id, suspended.id, noExpiry.id].sort());
      });

      it('deleteTasks with hasExpiresAt: false spares rows that set their own expiry', async () => {
        if (!bgStorage) return;
        const now = Date.now();
        const old = new Date(now - 2 * HOUR);
        const ttlOnly = createSampleTask({ status: 'completed', completedAt: old });
        const ownExpiry = createSampleTask({ status: 'completed', completedAt: old, expiresAt: new Date(now + HOUR) });
        for (const t of [ttlOnly, ownExpiry]) await bgStorage.createTask(t);

        await bgStorage.deleteTasks({
          status: 'completed',
          hasExpiresAt: false,
          dateFilterBy: 'completedAt',
          toDate: new Date(now - HOUR),
        });

        expect(await ids({})).toEqual([ownExpiry.id]);
      });
    });

    describe('execution ownership', () => {
      // Adapters store timestamps with differing precision (seconds for some
      // SQL dialects, ISO strings for schemaless stores), so compare with a
      // tolerance rather than for equality.
      const expectCloseTo = (actual: Date | undefined, expected: Date) => {
        const reader = actual as unknown;
        // Some adapters hand back ISO strings rather than Date instances.
        const asDate = reader instanceof Date ? reader : new Date(reader as string);
        expect(Number.isNaN(asDate.getTime())).toBe(false);
        expect(Math.abs(asDate.getTime() - expected.getTime())).toBeLessThan(5_000);
      };

      it('round-trips ownerId and leaseExpiresAt through createTask + getTask', async () => {
        if (!bgStorage) return;
        const leaseExpiresAt = new Date(Date.now() + 60_000);
        const task = createSampleTask({
          status: 'running',
          startedAt: new Date(),
          ownerId: 'worker-a',
          leaseExpiresAt,
        });
        await bgStorage.createTask(task);

        const result = await bgStorage.getTask(task.id);
        expect(result!.ownerId).toBe('worker-a');
        expectCloseTo(result!.leaseExpiresAt, leaseExpiresAt);
      });

      it('stores no owner for an unowned task', async () => {
        if (!bgStorage) return;
        const task = createSampleTask();
        await bgStorage.createTask(task);

        const result = await bgStorage.getTask(task.id);
        expect(result!.ownerId ?? null).toBeNull();
        expect(result!.leaseExpiresAt ?? null).toBeNull();
      });

      it('claims a pending task fenced on its unowned state', async () => {
        if (!bgStorage) return;
        const task = createSampleTask({ status: 'pending' });
        await bgStorage.createTask(task);

        const claimed = await bgStorage.updateTask(
          task.id,
          {
            status: 'running',
            startedAt: new Date(),
            ownerId: 'worker-a',
            leaseExpiresAt: new Date(Date.now() + 60_000),
          },
          { expectedStatus: 'pending', expectedOwnerId: null, expectedLeaseExpiresAt: null },
        );

        expect(claimed).toBe(true);
        const stored = await bgStorage.getTask(task.id);
        expect(stored!.status).toBe('running');
        expect(stored!.ownerId).toBe('worker-a');
        expectCloseTo(stored!.leaseExpiresAt, new Date(Date.now() + 60_000));
      });

      it('fences a pinned pending task on its owner and lease', async () => {
        if (!bgStorage) return;
        // `enqueue(..., { pinToWorker: true })` writes a pending row that
        // already carries its owner and lease.
        const task = createSampleTask({
          status: 'pending',
          ownerId: 'worker-a',
          leaseExpiresAt: new Date(Date.now() - 1_000),
        });
        await bgStorage.createTask(task);
        const pinned = (await bgStorage.getTask(task.id))!;
        expect(pinned.status).toBe('pending');
        expect(pinned.ownerId).toBe('worker-a');

        // A peer that observed no owner cannot claim it.
        expect(
          await bgStorage.updateTask(
            task.id,
            { status: 'running', startedAt: new Date(), ownerId: 'worker-b' },
            { expectedStatus: 'pending', expectedOwnerId: null, expectedLeaseExpiresAt: null },
          ),
        ).toBe(false);

        // Recovery fenced on the observed owner and lapsed lease unpins it once.
        const fence = {
          expectedStatus: 'pending' as const,
          expectedOwnerId: 'worker-a',
          expectedLeaseExpiresAt: pinned.leaseExpiresAt ?? null,
        };
        expect(
          await bgStorage.updateTask(
            task.id,
            { deliveryAttempts: 2, ownerId: undefined, leaseExpiresAt: undefined },
            fence,
          ),
        ).toBe(true);
        expect(
          await bgStorage.updateTask(
            task.id,
            { deliveryAttempts: 3, ownerId: undefined, leaseExpiresAt: undefined },
            fence,
          ),
        ).toBe(false);
        const recovered = (await bgStorage.getTask(task.id))!;
        expect(recovered.status).toBe('pending');
        expect(recovered.deliveryAttempts).toBe(2);
        expect(recovered.ownerId ?? null).toBeNull();
        expect(recovered.leaseExpiresAt ?? null).toBeNull();
      });

      it('renews a pinned pending lease only for its owner', async () => {
        if (!bgStorage) return;
        const task = createSampleTask({
          status: 'pending',
          ownerId: 'worker-a',
          leaseExpiresAt: new Date(Date.now() + 10_000),
        });
        await bgStorage.createTask(task);

        const renewedAt = new Date(Date.now() + 60_000);
        expect(
          await bgStorage.updateTask(
            task.id,
            { leaseExpiresAt: new Date(Date.now() + 60_000) },
            { expectedStatus: 'pending', expectedOwnerId: 'worker-b' },
          ),
        ).toBe(false);
        expect(
          await bgStorage.updateTask(
            task.id,
            { leaseExpiresAt: renewedAt },
            { expectedStatus: 'pending', expectedOwnerId: 'worker-a' },
          ),
        ).toBe(true);
        const stored = (await bgStorage.getTask(task.id))!;
        expect(stored.status).toBe('pending');
        expect(stored.ownerId).toBe('worker-a');
        expectCloseTo(stored.leaseExpiresAt, renewedAt);
      });

      it('refuses a claim fenced on an owner that does not match', async () => {
        if (!bgStorage) return;
        const task = createSampleTask({
          status: 'running',
          startedAt: new Date(),
          ownerId: 'worker-a',
          leaseExpiresAt: new Date(Date.now() + 60_000),
        });
        await bgStorage.createTask(task);

        expect(
          await bgStorage.updateTask(
            task.id,
            { ownerId: 'worker-b', leaseExpiresAt: new Date(Date.now() + 60_000) },
            { expectedOwnerId: null },
          ),
        ).toBe(false);
        expect((await bgStorage.getTask(task.id))!.ownerId).toBe('worker-a');
      });

      it('reclaims an expired lease fenced on the stale owner and expiry', async () => {
        if (!bgStorage) return;
        const task = createSampleTask({
          status: 'running',
          startedAt: new Date(Date.now() - 120_000),
          ownerId: 'worker-a',
          leaseExpiresAt: new Date(Date.now() - 60_000),
        });
        await bgStorage.createTask(task);

        // Fence on the ownership state read back through the store, not on the
        // Date that was written. Adapters round-trip timestamps with differing
        // precision; a fence that only matches the original Date would fail on
        // a store that truncates or reformats it, silently stalling recovery.
        const observed = await bgStorage.getTask(task.id);
        expect(observed!.ownerId).toBe('worker-a');
        expect(observed!.leaseExpiresAt).toBeDefined();

        const reclaimed = await bgStorage.updateTask(
          task.id,
          { status: 'pending', startedAt: undefined, ownerId: undefined, leaseExpiresAt: undefined },
          {
            expectedStatus: 'running',
            expectedOwnerId: observed!.ownerId,
            expectedLeaseExpiresAt: observed!.leaseExpiresAt ?? null,
          },
        );

        expect(reclaimed).toBe(true);
        const stored = await bgStorage.getTask(task.id);
        expect(stored!.status).toBe('pending');
        expect(stored!.ownerId ?? null).toBeNull();
        expect(stored!.leaseExpiresAt ?? null).toBeNull();
      });

      it('requires the fenced lease expiry to match, not just the owner', async () => {
        if (!bgStorage) return;
        const task = createSampleTask({
          status: 'running',
          startedAt: new Date(Date.now() - 120_000),
          ownerId: 'worker-a',
          leaseExpiresAt: new Date(Date.now() - 60_000),
        });
        await bgStorage.createTask(task);

        expect(
          await bgStorage.updateTask(
            task.id,
            { status: 'pending', ownerId: undefined, leaseExpiresAt: undefined },
            {
              expectedStatus: 'running',
              expectedOwnerId: 'worker-a',
              expectedLeaseExpiresAt: new Date(Date.now() - 30_000),
            },
          ),
        ).toBe(false);
        expect((await bgStorage.getTask(task.id))!.status).toBe('running');
      });

      it('reclaims a running task that has no recorded ownership', async () => {
        if (!bgStorage) return;
        // Rows written before durable ownership existed carry no owner/lease.
        const task = createSampleTask({ status: 'running', startedAt: new Date(Date.now() - 60_000) });
        await bgStorage.createTask(task);

        const reclaimed = await bgStorage.updateTask(
          task.id,
          { status: 'pending', startedAt: undefined, ownerId: undefined, leaseExpiresAt: undefined },
          { expectedStatus: 'running', expectedOwnerId: null, expectedLeaseExpiresAt: null },
        );

        expect(reclaimed).toBe(true);
        expect((await bgStorage.getTask(task.id))!.status).toBe('pending');
      });

      it('rejects a reclaim that another worker already applied', async () => {
        if (!bgStorage) return;
        const task = createSampleTask({
          status: 'running',
          startedAt: new Date(Date.now() - 120_000),
          ownerId: 'worker-a',
          leaseExpiresAt: new Date(Date.now() - 60_000),
        });
        await bgStorage.createTask(task);

        // Both workers read the same stale ownership back through the store and
        // race to reclaim it. The first reclaim wins; the second must be
        // rejected because that state is gone.
        const observed = await bgStorage.getTask(task.id);
        const fence = {
          expectedStatus: 'running' as const,
          expectedOwnerId: observed!.ownerId ?? null,
          expectedLeaseExpiresAt: observed!.leaseExpiresAt ?? null,
        };
        const first = await bgStorage.updateTask(
          task.id,
          { status: 'pending', ownerId: undefined, leaseExpiresAt: undefined },
          fence,
        );
        const second = await bgStorage.updateTask(
          task.id,
          { status: 'pending', ownerId: undefined, leaseExpiresAt: undefined },
          fence,
        );

        expect(first).toBe(true);
        expect(second).toBe(false);
      });

      it('renews a lease fenced on the current owner', async () => {
        if (!bgStorage) return;
        const task = createSampleTask({
          status: 'running',
          startedAt: new Date(),
          ownerId: 'worker-a',
          leaseExpiresAt: new Date(Date.now() + 5_000),
        });
        await bgStorage.createTask(task);

        const renewed = await bgStorage.updateTask(
          task.id,
          { leaseExpiresAt: new Date(Date.now() + 60_000) },
          { expectedStatus: 'running', expectedOwnerId: 'worker-a' },
        );

        expect(renewed).toBe(true);
        expectCloseTo((await bgStorage.getTask(task.id))!.leaseExpiresAt, new Date(Date.now() + 60_000));
      });

      it('refuses to renew a lease held by another owner', async () => {
        if (!bgStorage) return;
        const leaseExpiresAt = new Date(Date.now() + 5_000);
        const task = createSampleTask({
          status: 'running',
          startedAt: new Date(),
          ownerId: 'worker-a',
          leaseExpiresAt,
        });
        await bgStorage.createTask(task);

        expect(
          await bgStorage.updateTask(
            task.id,
            { leaseExpiresAt: new Date(Date.now() + 60_000) },
            { expectedStatus: 'running', expectedOwnerId: 'worker-b' },
          ),
        ).toBe(false);
        const unchanged = await bgStorage.getTask(task.id);
        expect(unchanged!.ownerId).toBe('worker-a');
        expectCloseTo(unchanged!.leaseExpiresAt, leaseExpiresAt);
      });

      it('clears a lease fenced on its owner so another worker can take over', async () => {
        if (!bgStorage) return;
        const task = createSampleTask({
          status: 'running',
          startedAt: new Date(),
          ownerId: 'worker-a',
          leaseExpiresAt: new Date(Date.now() + 60_000),
        });
        await bgStorage.createTask(task);

        expect(
          await bgStorage.updateTask(
            task.id,
            { ownerId: undefined, leaseExpiresAt: undefined },
            { expectedOwnerId: 'worker-a' },
          ),
        ).toBe(true);

        const released = await bgStorage.getTask(task.id);
        expect(released!.ownerId ?? null).toBeNull();
        expect(released!.leaseExpiresAt ?? null).toBeNull();
      });

      it('refuses to clear a lease held by another owner', async () => {
        if (!bgStorage) return;
        const task = createSampleTask({
          status: 'running',
          startedAt: new Date(),
          ownerId: 'worker-a',
          leaseExpiresAt: new Date(Date.now() + 60_000),
        });
        await bgStorage.createTask(task);

        expect(
          await bgStorage.updateTask(
            task.id,
            { ownerId: undefined, leaseExpiresAt: undefined },
            { expectedOwnerId: 'worker-b' },
          ),
        ).toBe(false);
        expect((await bgStorage.getTask(task.id))!.ownerId).toBe('worker-a');
      });

      it('fences terminal writes on the recorded owner', async () => {
        if (!bgStorage) return;
        const task = createSampleTask({
          status: 'running',
          startedAt: new Date(),
          ownerId: 'worker-a',
          leaseExpiresAt: new Date(Date.now() + 60_000),
        });
        await bgStorage.createTask(task);

        const superseded = await bgStorage.updateTask(
          task.id,
          { status: 'completed', result: { won: false }, completedAt: new Date() },
          { expectedStatus: 'running', expectedOwnerId: 'worker-b' },
        );
        expect(superseded).toBe(false);
        expect((await bgStorage.getTask(task.id))!.status).toBe('running');

        const current = await bgStorage.updateTask(
          task.id,
          { status: 'completed', result: { won: true }, completedAt: new Date() },
          { expectedStatus: 'running', expectedOwnerId: 'worker-a' },
        );
        expect(current).toBe(true);
        const completed = await bgStorage.getTask(task.id);
        expect(completed!.status).toBe('completed');
        expect(completed!.result).toEqual({ won: true });
      });

      it('clears ownership when ownerId and leaseExpiresAt are written as undefined', async () => {
        if (!bgStorage) return;
        const task = createSampleTask({
          status: 'running',
          startedAt: new Date(),
          ownerId: 'worker-a',
          leaseExpiresAt: new Date(Date.now() + 60_000),
        });
        await bgStorage.createTask(task);

        expect(
          await bgStorage.updateTask(task.id, {
            status: 'pending',
            startedAt: undefined,
            ownerId: undefined,
            leaseExpiresAt: undefined,
          }),
        ).toBe(true);

        const cleared = await bgStorage.getTask(task.id);
        expect(cleared!.status).toBe('pending');
        expect(cleared!.ownerId ?? null).toBeNull();
        expect(cleared!.leaseExpiresAt ?? null).toBeNull();
      });
    });

    describe('suspension fence', () => {
      // A suspended task's open questions live in its metadata. A reply to the
      // first suspension that arrives after the task resumed and suspended
      // again must not overwrite the second suspension's questions: status is
      // `suspended` both times and owner/lease are cleared on suspend, so only
      // `suspendedAt` tells the two suspensions apart.
      const firstSuspendedAt = new Date(Date.now() - 60_000);
      const secondSuspendedAt = new Date(Date.now() - 10_000);

      const suspendTwice = async () => {
        const task = createSampleTask({
          status: 'suspended',
          startedAt: new Date(Date.now() - 120_000),
          suspendedAt: firstSuspendedAt,
          metadata: { question: 'K1' },
        });
        await bgStorage.createTask(task);
        // Fence on values read back through the store; adapters round-trip
        // timestamps with differing precision.
        const first = (await bgStorage.getTask(task.id))!;

        // Resumed, ran, and suspended again on a new question.
        expect(
          await bgStorage.updateTask(
            task.id,
            { status: 'running', suspendedAt: undefined, ownerId: 'worker-a' },
            { expectedStatus: 'suspended', expectedSuspendedAt: first.suspendedAt ?? null },
          ),
        ).toBe(true);
        expect(
          await bgStorage.updateTask(
            task.id,
            { status: 'suspended', suspendedAt: secondSuspendedAt, ownerId: undefined, metadata: { question: 'K2' } },
            { expectedStatus: 'running' },
          ),
        ).toBe(true);
        const second = (await bgStorage.getTask(task.id))!;
        return { task, first, second };
      };

      it('rejects an answer meant for an earlier suspension of the task', async () => {
        if (!bgStorage) return;
        const { task, first } = await suspendTwice();

        const stale = await bgStorage.updateTask(
          task.id,
          { metadata: { question: 'K1', answer: 'for K1' } },
          { expectedStatus: 'suspended', expectedSuspendedAt: first.suspendedAt ?? null },
        );

        expect(stale).toBe(false);
        expect((await bgStorage.getTask(task.id))!.metadata).toEqual({ question: 'K2' });
      });

      it('applies an answer for the current suspension', async () => {
        if (!bgStorage) return;
        const { task, second } = await suspendTwice();
        expect(second.suspendedAt).toBeDefined();

        const applied = await bgStorage.updateTask(
          task.id,
          { metadata: { question: 'K2', answer: 'for K2' } },
          { expectedStatus: 'suspended', expectedSuspendedAt: second.suspendedAt ?? null },
        );

        expect(applied).toBe(true);
        expect((await bgStorage.getTask(task.id))!.metadata).toEqual({ question: 'K2', answer: 'for K2' });
      });

      it('matches a null fence against a task that was never suspended', async () => {
        if (!bgStorage) return;
        const task = createSampleTask({ status: 'pending' });
        await bgStorage.createTask(task);

        expect(await bgStorage.updateTask(task.id, { retryCount: 1 }, { expectedSuspendedAt: null })).toBe(true);
        expect((await bgStorage.getTask(task.id))!.retryCount).toBe(1);
      });

      it('rejects a null fence against a suspended task', async () => {
        if (!bgStorage) return;
        const task = createSampleTask({ status: 'suspended', suspendedAt: firstSuspendedAt, retryCount: 0 });
        await bgStorage.createTask(task);

        expect(await bgStorage.updateTask(task.id, { retryCount: 1 }, { expectedSuspendedAt: null })).toBe(false);
        expect((await bgStorage.getTask(task.id))!.retryCount).toBe(0);
      });

      it('matches a null fence once the suspension time has been cleared on resume', async () => {
        if (!bgStorage) return;
        const task = createSampleTask({ status: 'suspended', suspendedAt: firstSuspendedAt });
        await bgStorage.createTask(task);
        expect(await bgStorage.updateTask(task.id, { status: 'running', suspendedAt: undefined })).toBe(true);
        expect((await bgStorage.getTask(task.id))!.suspendedAt ?? null).toBeNull();

        expect(
          await bgStorage.updateTask(
            task.id,
            { retryCount: 1 },
            { expectedStatus: 'running', expectedSuspendedAt: null },
          ),
        ).toBe(true);
        expect((await bgStorage.getTask(task.id))!.retryCount).toBe(1);
      });
    });
  });
}

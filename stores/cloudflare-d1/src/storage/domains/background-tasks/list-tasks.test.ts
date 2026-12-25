import { randomUUID } from 'node:crypto';
import { createSampleTask } from '@internal/storage-test-utils';
import { Miniflare } from 'miniflare';
import { afterAll, describe, expect, it } from 'vitest';

import { D1Store } from '../../index';

const mf = new Miniflare({ modules: true, script: 'export default {};', d1Databases: { TEST_DB: ':memory:' } });
const store = new D1Store({ id: 'list-tasks', binding: await mf.getD1Database('TEST_DB') });
afterAll(() => mf.dispose());

describe('listTasks', () => {
  it('lists only the tasks of the resource asked for', async () => {
    await store.init();
    const tasks = (await store.getStore('backgroundTasks'))!;
    const [mine, theirs] = [randomUUID(), randomUUID()];
    await tasks.createTask(createSampleTask({ resourceId: mine }));
    await tasks.createTask(createSampleTask({ resourceId: theirs }));

    const { tasks: listed, total } = await tasks.listTasks({ resourceId: mine });
    expect(listed.map(task => task.resourceId)).toEqual([mine]);
    expect(total).toBe(1);
  });
});

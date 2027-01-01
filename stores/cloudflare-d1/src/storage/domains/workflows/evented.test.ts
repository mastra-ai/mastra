import { Miniflare } from 'miniflare';
import { afterAll, vi } from 'vitest';

import { describeEventedStoreCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/store-cases';
import { D1Store } from '../../index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const mf = new Miniflare({ modules: true, script: 'export default {};', d1Databases: { TEST_DB: ':memory:' } });
const binding = await mf.getD1Database('TEST_DB');
afterAll(() => mf.dispose());

describeEventedStoreCases(name => {
  const tablePrefix = `${name}_`;
  return {
    connect: async () => {
      const store = new D1Store({ id: tablePrefix, binding, tablePrefix });
      await store.init();
      return store;
    },
    countV1Snapshots: async () => {
      const row = await binding
        .prepare(`SELECT COUNT(*) AS n FROM ${tablePrefix}mastra_workflow_snapshot`)
        .first<{ n: number }>();
      return row!.n;
    },
  };
});

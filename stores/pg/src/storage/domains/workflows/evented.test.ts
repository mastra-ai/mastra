import { afterAll } from 'vitest';
import { describeEventedStoreCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/store-cases';
import { PostgresStore } from '../../index';
import { TEST_CONFIG } from '../../test-utils';

describeEventedStoreCases(name => {
  const schemaName = `${name}_${Date.now()}`;
  // Each store opens its own connection pool, as separate pods do.
  const open = () => new PostgresStore({ ...TEST_CONFIG, id: name, schemaName });
  const admin = open();
  const stores = [admin];
  afterAll(async () => {
    await admin.db.none(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await Promise.all(stores.map(store => store.close()));
  });
  return {
    connect: async () => {
      const store = open();
      stores.push(store);
      await store.init();
      return store;
    },
    countV1Snapshots: async () => {
      const { n } = await admin.db.one(`SELECT count(*)::int AS n FROM "${schemaName}".mastra_workflow_snapshot`);
      return n;
    },
  };
});

import { Pool } from 'pg';
import { PostgresStore, type KnowledgePG } from '../../index.js';

process.on('message', async () => {
  const pool = new Pool({ connectionString: process.env.KNOWLEDGE_PG_URL! });
  try {
    const store = new PostgresStore({ id: 'opening', pool, schemaName: process.argv[2] });
    await store.initKnowledge();
    await ((await store.getStore('knowledge')) as KnowledgePG).verifyPageFills();
    process.send?.('upgraded');
  } catch (error) {
    process.send?.(String(error));
  }
  await pool.end();
  process.disconnect();
});
process.send?.('ready');

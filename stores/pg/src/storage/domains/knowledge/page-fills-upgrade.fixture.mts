import { Pool } from 'pg';
import { PostgresStore } from '../../index.js';

process.on('message', async () => {
  const pool = new Pool({ connectionString: process.env.KNOWLEDGE_PG_URL! });
  try {
    const store = new PostgresStore({ id: 'opening', pool, schemaName: process.argv[2] });
    await store.initKnowledge();
    process.send?.('upgraded');
  } catch (error) {
    process.send?.(String(error));
  }
  await pool.end();
  process.disconnect();
});
process.send?.('ready');

import { Pool } from 'pg';
import { KnowledgePG } from './index.ts';
const pool = new Pool({ connectionString: process.env.KNOWLEDGE_PG_URL });
const store = new KnowledgePG({ pool, schemaName: process.argv[2], autoMigrateKnowledgeLinkIndexes: true });
process.on('message', async action => {
  if (action === 'open') {
    await store.verifyKnowledgeLimits();
    process.send?.('opened');
  } else {
    await pool.end();
    process.disconnect();
  }
});
process.send?.('ready');

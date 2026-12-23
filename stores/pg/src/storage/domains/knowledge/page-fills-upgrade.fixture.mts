import { KnowledgePG } from './index.js';

process.on('message', async () => {
  try {
    await KnowledgePG.migrateKnowledgePageFills({
      connectionString: process.env.KNOWLEDGE_PG_URL!,
      schemaName: process.argv[2],
    });
    process.send?.('upgraded');
  } catch (error) {
    process.send?.(String(error));
  }
  process.disconnect();
});
process.send?.('ready');

import { KnowledgeLibSQL } from './index.js';

process.on('message', async () => {
  try {
    await KnowledgeLibSQL.migrateKnowledgePageFills({ url: process.argv[2]! });
    process.send?.('upgraded');
  } catch (error) {
    process.send?.(String(error));
  }
  process.disconnect();
});
process.send?.('ready');

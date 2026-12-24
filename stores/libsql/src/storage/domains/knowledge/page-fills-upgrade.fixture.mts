import { LibSQLStore, type KnowledgeLibSQL } from '../../index.js';

process.on('message', async () => {
  const store = new LibSQLStore({ id: 'opening', url: process.argv[2]! });
  try {
    await store.initKnowledge();
    await ((await store.getStore('knowledge')) as KnowledgeLibSQL).verifyPageFills();
    process.send?.('upgraded');
  } catch (error) {
    process.send?.(String(error));
  }
  await store.close();
  process.disconnect();
});
process.send?.('ready');

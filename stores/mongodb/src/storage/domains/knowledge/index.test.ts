import { randomUUID } from 'node:crypto';
import {
  createKnowledgeKeepApartTests,
  createKnowledgeLegacyUpgradeTests,
  createKnowledgePageStoreTests,
  createKnowledgeSchemaDefinitionTests,
  saveKnowledgeDefinitionPage,
  createKnowledgeTypedPageTests,
} from '@internal/storage-test-utils';
import { ConsoleLogger } from '@mastra/core/logger';
import { Collection, MongoClient } from 'mongodb';
import { afterAll, expect, it, vi } from 'vitest';

import { KnowledgeMongoDB } from './index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const uri =
  process.env.MONGODB_URL ||
  process.env.MONGODB_RS_URL ||
  'mongodb://mongodb:mongodb@localhost:27018/?authSource=admin&directConnection=true&serverSelectionTimeoutMS=2000';

createKnowledgeTypedPageTests(() => new KnowledgeMongoDB({ uri, dbName: 'knowledge_contract_test' }));
createKnowledgePageStoreTests(() => new KnowledgeMongoDB({ uri, dbName: 'knowledge_contract_test' }));
createKnowledgeKeepApartTests(() => new KnowledgeMongoDB({ uri, dbName: 'knowledge_contract_test' }));

it('keeps saving pages before and after an administrator creates the definitions collection', async () => {
  const dbName = `definitions_${randomUUID().slice(0, 8)}`;
  const admin = client.db(dbName);
  const table = 'mastra_knowledge_schema_definitions';
  await new KnowledgeMongoDB({ uri, dbName }).init();
  await admin.dropCollection(table);
  const collections = await admin.listCollections().toArray();
  const resource = (collection: string) => ({ db: dbName, collection });
  const actions = ['find', 'insert', 'update', 'remove'];
  const url = new URL(uri);
  url.username = 'writer';
  url.password = randomUUID();
  url.searchParams.set('authSource', dbName);
  const open = async () => {
    const store = new KnowledgeMongoDB({ uri: url.toString(), dbName });
    await store.init();
    return store;
  };
  const warn = vi.spyOn(ConsoleLogger.prototype, 'warn');
  try {
    await admin.command({
      createRole: 'writer',
      roles: [],
      privileges: [
        { resource: resource(''), actions: ['listCollections'] },
        ...collections.map(({ name }) => ({
          resource: resource(name),
          actions: [...actions, 'listIndexes', 'createIndex', 'dropIndex'],
        })),
      ],
    });
    await admin.command({ createUser: 'writer', pwd: url.password, roles: ['writer'] });
    expect(await saveKnowledgeDefinitionPage(await open(), 'missing')).toBeNull();
    await admin.collection(table).createIndex({ name: 1, fingerprint: 1 }, { unique: true });
    warn.mockClear();
    const store = await open();
    expect(await saveKnowledgeDefinitionPage(store, 'denied')).toBeNull();
    expect(await saveKnowledgeDefinitionPage(store, 'again')).toBeNull();
    expect(warn.mock.calls.filter(([message]) => String(message).includes(table))).toHaveLength(1);
    await admin.command({ grantPrivilegesToRole: 'writer', privileges: [{ resource: resource(table), actions }] });
    expect(await saveKnowledgeDefinitionPage(store, 'granted')).not.toBeNull();
  } finally {
    warn.mockRestore();
    await admin.command({ dropAllUsersFromDatabase: 1 });
    await admin.command({ dropAllRolesFromDatabase: 1 });
    await admin.dropDatabase();
  }
});

it('warns why creating definition storage failed', async () => {
  const dbName = 'knowledge_contract_test';
  const store = new KnowledgeMongoDB({ uri, dbName });
  await store.dangerouslyReset();
  await client.db(dbName).dropCollection('mastra_knowledge_schema_definitions');
  const index = vi
    .spyOn(Collection.prototype, 'createIndex')
    .mockRejectedValueOnce(new Error('Disk full at mongodb://app:private@example.org/db'));
  const warn = vi.spyOn(ConsoleLogger.prototype, 'warn');
  try {
    await store.init();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Disk full'));
    expect(JSON.stringify(warn.mock.calls)).not.toContain('example.org');
  } finally {
    index.mockRestore();
    warn.mockRestore();
  }
});

createKnowledgeSchemaDefinitionTests(
  () => new KnowledgeMongoDB({ uri, dbName: 'knowledge_contract_test' }),
  () => client.db('knowledge_contract_test').dropCollection('mastra_knowledge_schema_definitions'),
);

const LEGACY_DB = 'knowledge_legacy_test';
const client = new MongoClient(uri);
const db = client.db(LEGACY_DB);
afterAll(() => client.close());
const knowledgeCollections = async () =>
  (await db.listCollections({}, { nameOnly: true }).toArray())
    .map(collection => collection.name)
    .filter(name => name.startsWith('mastra_knowledge_'));

createKnowledgeLegacyUpgradeTests({
  createStore: () => new KnowledgeMongoDB({ uri, dbName: LEGACY_DB }),
  clear: async () => {
    await db.dropDatabase();
    await db.collection('existing_domain').insertOne({ id: 'preserved' });
  },
  // The collections @mastra/mongodb 1.24.1 created; documents only where rows are asked for.
  createPublishedLayout: async ({ rows }) => {
    for (const name of [
      'mastra_knowledge_nodes',
      'mastra_knowledge_records',
      'mastra_knowledge_semantic_outbox',
      'mastra_knowledge_mentions',
      'mastra_knowledge_activity',
      'mastra_knowledge_access_state',
    ]) {
      await db.createCollection(name);
    }
    await db
      .collection('mastra_knowledge_nodes')
      .createIndex({ type: 1, scopeKey: 1, canonicalName: 1 }, { unique: true });
    if (!rows) return;
    await db.collection('mastra_knowledge_access_state').insertOne({ id: 'knowledge', epoch: 1, schemaVersion: 2 });
    await db.collection('mastra_knowledge_nodes').insertOne({ id: '01LEGACY', name: 'Legacy' });
    await db.collection('mastra_knowledge_records').insertOne({ id: '01REC', node: '01LEGACY' });
    await db
      .collection('mastra_knowledge_mentions')
      .insertOne({ sourceType: 'record', sourceId: '01REC', recordId: '01REC' });
    await db.collection('mastra_knowledge_activity').insertOne({ id: '01ACT', action: 'create', recordType: 'node' });
  },
  recreateLegacyTables: async () => {
    await db.collection('mastra_knowledge_records').createIndex({ node: 1 });
    await db.collection('mastra_knowledge_semantic_outbox').createIndex({ id: 1 });
    await db.collection('mastra_knowledge_nodes').insertOne({ id: '01OLD', name: 'Old' });
  },
  knowledgeTables: knowledgeCollections,
  otherTableRows: () => db.collection('existing_domain').countDocuments(),
});

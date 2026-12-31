import { Collection, MongoClient } from 'mongodb';
import type { AggregationCursor, Document } from 'mongodb';
import { afterAll, afterEach, expect, it, vi } from 'vitest';

import { KnowledgeMongoDB } from './index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const uri =
  process.env.MONGODB_URL ||
  process.env.MONGODB_RS_URL ||
  'mongodb://mongodb:mongodb@localhost:27018/?authSource=admin&directConnection=true&serverSelectionTimeoutMS=2000';
const dbName = 'knowledge_search_note_parent_test';
const store = new KnowledgeMongoDB({ uri, dbName });
const raw = new MongoClient(uri);
const provenance = { author: 'alex' };

afterEach(() => vi.restoreAllMocks());
afterAll(() => raw.close());

it.each([undefined, { open: true }])(
  'does not return a note with a parent page that left the reader scopes during the search (properties: %j)',
  async properties => {
    await store.dangerouslyReset();
    const { scope: acme } = await store.materializeScope({
      address: 'org:acme',
      declaration: 'org:$orgId',
      name: 'Acme',
      provenance,
    });
    const { scope: secret } = await store.materializeScope({
      address: 'org:secret',
      declaration: 'org:$orgId',
      name: 'Secret',
      provenance,
    });
    const page = await store.createPage({
      parentId: acme.id,
      name: 'Runbook',
      body: 'Private details',
      record: { properties: { open: true } },
      provenance,
    });
    await store.addNote({
      pageId: page.id,
      text: 'kubectl access',
      stampScopeIds: [acme.id],
      mentions: [],
      provenance,
    });

    // A concurrent writer moves the page to a scope the reader can't read, right after the ranked note
    // query and before the note's parent is read.
    let moved = false;
    const aggregate = Collection.prototype.aggregate;
    vi.spyOn(Collection.prototype, 'aggregate').mockImplementation(function (
      this: Collection<Document>,
      pipeline?: Document[],
      options?: Document,
    ) {
      const cursor = aggregate.call(this, pipeline, options) as AggregationCursor<Document>;
      const ranked = JSON.stringify(pipeline ?? []).includes('searchScore');
      if (moved || !ranked || this.collectionName !== 'mastra_knowledge_notes') return cursor;
      const move = async () => {
        moved = true;
        await raw
          .db(dbName)
          .collection('mastra_knowledge_pages')
          .updateOne({ id: page.id }, { $set: { scopeId: secret.id } });
      };
      if (properties) {
        const iterate = cursor[Symbol.asyncIterator].bind(cursor);
        cursor[Symbol.asyncIterator] = async function* () {
          yield* iterate();
          await move();
        };
      } else {
        const toArray = cursor.toArray.bind(cursor);
        cursor.toArray = async () => {
          const rows = await toArray();
          await move();
          return rows;
        };
      }
      return cursor;
    });
    const hits = await store.searchPages({
      query: 'kubectl',
      properties,
      read: { addresses: ['org:acme'], prefixes: [], children: [] },
    });
    expect(moved).toBe(true);
    expect(hits).toEqual([]);
  },
);

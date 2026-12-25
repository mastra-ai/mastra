import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Knowledge, KnowledgeImporter } from '@mastra/core/knowledge';
import { expect, it } from 'vitest';
import { LibSQLStore } from '../../index';

it('repairs incoming and sibling links against the final installed tree and rolls back repairs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'template-links-'));
  const storage = new LibSQLStore({ id: 'links', url: pathToFileURL(join(dir, 'links.db')).href });
  try {
    await storage.init();
    const scope = 'org:acme';
    const parameters = { type: 'object' as const, properties: {} };
    const record = { schema: 'records', type: 'folder', properties: {} };
    const templates = (revision: string, name: string) => ({
      desk: {
        revision,
        parameters,
        build: () => ({
          ...record,
          name: 'Desk',
          body: `[[${name}]]`,
          children: [{ key: 'child', instanceId: 'local', definition: 'child', revision, parameters: {} }],
        }),
      },
      child: { revision, parameters, build: () => ({ ...record, name }) },
    });
    class Source extends KnowledgeImporter({ id: 'support', label: 'Support' }) {
      templates = templates('1', 'Queue');
      async import() {}
    }
    const source = new Source({ id: 'local', target: `${scope}#root` });
    const kb = new Knowledge({
      storage,
      scopes: { 'org:$id': { access: [{ principal: 'self', role: 'owner' }] } },
      importers: [source],
      propertySchemas: {
        records: { strict: true, revision: '1', types: { folder: { propertiesSchema: parameters } } },
      },
    });
    const store = await kb.getStorage();
    const { page: root } = await kb.upsertPage({ scope, path: 'root', name: 'Root', body: '[[Queue]]' });
    const { page: other } = await kb.upsertPage({ scope, path: 'other', name: 'Other', body: '[[Later]]' });
    const out = async (id: string) =>
      (await store.listPageLinks({ pageIds: [id], read: 'all', direction: 'out' })).map(link => link.toPageId);
    const { page: reference } = await kb.upsertPage({
      scope,
      path: 'reference',
      name: 'Reference',
      body: '[[org:acme#root/desk]]',
    });
    expect(await out(reference.id)).toEqual([]);
    const installation = {
      requestId: 'one',
      definition: 'support/desk',
      revision: '1',
      key: 'desk',
      instanceId: 'local',
      parameters: {},
      parentId: root.id,
      expectedVersion: root.version,
      principals: [scope],
    };
    const receipt = await kb.installTemplate(installation);
    const desk = receipt.pages[0]!.id,
      child = receipt.pages[1]!.id;
    expect(await out(reference.id)).toEqual([desk]);
    expect(await out(root.id)).toEqual([child]);
    source.templates = templates('2', 'Later');
    const upgrade = { installation, revision: '2' };
    const review = await kb.upgradeTemplate(upgrade);
    const transaction = store.transaction.bind(store);
    store.transaction = fn =>
      transaction(async tx => {
        await fn(tx);
        throw Error('interrupt before commit');
      });
    await expect(kb.upgradeTemplate(upgrade, review)).rejects.toThrow('interrupt before commit');
    store.transaction = transaction;
    expect(await out(root.id)).toEqual([child]);
    expect(await out(other.id)).toEqual([]);
    await kb.upgradeTemplate(upgrade, review);
    expect(await out(root.id)).toEqual([]);
    expect(await out(other.id)).toEqual([child]);
    expect(await out(desk)).toEqual([child]);
  } finally {
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

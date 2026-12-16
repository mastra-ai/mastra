import { describe, expect, it } from 'vitest';
import { InMemoryStore } from '../../storage';
import {
  checkKnowledgeSchemaRef,
  KnowledgeSequenceSchemaInvalidError,
  KnowledgeUnsupportedCapabilityError,
  planKnowledgeImporterSchemas,
} from '../../storage/domains/knowledge';
import { Knowledge } from '../index';
import { KnowledgeImporter } from './define';
import type { KnowledgeImporterContext } from './define';

/** Importers that bring their own property schemas, so a sequence importer needs no config entry. */

const feedback = {
  description: 'One piece of customer feedback.',
  types: {
    bug: {
      label: 'Bug',
      propertiesSchema: {
        type: 'object' as const,
        properties: { severity: { type: 'string' as const } },
        required: ['severity'],
      },
    },
  },
};

const feedbackImporter = (propertySchemas: Record<string, unknown> = { feedback }) =>
  class extends KnowledgeImporter({ id: 'feedback', label: 'Feedback', propertySchemas: propertySchemas as never }) {
    async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
      await ctx.items.upsert({
        sourceId: 'feedback',
        title: 'Feedback',
        body: '',
        sequence: { itemSchema: 'feedback' },
      });
      await ctx.items.sequenceItem('feedback', {
        externalId: 'f1',
        occurredAt: new Date().toISOString(),
        title: 'Checkout fails',
        type: 'bug',
        properties: { severity: 'high' },
      });
      await ctx.items.sequenceItem('feedback', {
        externalId: 'f2',
        occurredAt: new Date().toISOString(),
        title: 'No severity',
        type: 'bug',
        properties: {},
      });
    }
  };

async function storedSequence(knowledge: Knowledge) {
  const storage = await knowledge.getStorage();
  const [scope] = await storage.getScopesByAddress(['docs:acme']);
  const page = await storage.getPageByPath({ scopeId: scope!.id, path: ['crm', 'feedback'], read: 'all' });
  if (!page) return { itemSchema: undefined, items: [] };
  const sequence = await storage.sequences!.getSequence({ pageId: page.id });
  const { items } = await storage.sequences!.listItems({ sequenceId: page.id, read: 'all' as never, limit: 10 });
  return { itemSchema: sequence?.itemSchema, items: items.map(item => item.externalId).sort() };
}

const other = { description: 'Something else.' };
const otherImporter = class extends KnowledgeImporter({
  id: 'other',
  label: 'Other',
  propertySchemas: { feedback: other },
}) {
  async import() {}
};

describe('importer property schemas', () => {
  it('reads no schemas from a released adapter without importer-schema methods', async () => {
    const knowledge = new Knowledge({ storage: new InMemoryStore(), scopes: { 'docs:$orgId': {} } });
    const storage = await knowledge.getStorage();
    Object.defineProperty(storage.sequences, 'listImporterSchemas', { value: undefined });
    expect(await storage.getSchemas()).toEqual({});
    expect(await knowledge.schema('feedback/feedback')).toBeNull();
  });

  it('refuses schema saves clearly on a released adapter without the save method', async () => {
    const knowledge = new Knowledge({ storage: new InMemoryStore(), scopes: { 'docs:$orgId': {} } });
    const storage = await knowledge.getStorage();
    Object.defineProperty(storage.sequences, 'saveImporterSchemas', { value: undefined });
    await expect(storage.saveImporterSchemas({ importer: 'feedback', propertySchemas: { feedback } })).rejects.toThrow(
      KnowledgeUnsupportedCapabilityError,
    );
  });

  it.each([null, false, 42, 'bad schema', []])('replaces a malformed stored schema: %j', stored => {
    expect(
      planKnowledgeImporterSchemas({ importer: 'feedback', stored: { feedback: stored }, declared: { feedback } }),
    ).toEqual({ feedback });
  });

  it('drops malformed stored type entries instead of throwing', () => {
    const stored = { ...feedback, types: { bug: null, old: 'bad type' } };
    expect(
      planKnowledgeImporterSchemas({ importer: 'feedback', stored: { feedback: stored }, declared: { feedback } }),
    ).toEqual({ feedback });
  });

  it('keeps a stored type named after an object built-in when the declaration omits it', () => {
    const constructorType = {
      propertiesSchema: { type: 'object' as const, properties: { source: { type: 'string' as const } } },
    };
    const stored = { ...feedback, types: { ...feedback.types, constructor: constructorType } };
    expect(
      planKnowledgeImporterSchemas({ importer: 'feedback', stored: { feedback: stored }, declared: { feedback } }),
    ).toEqual({});
  });

  it('puts declared schemas on the definition and the manifest under their own names', () => {
    const Importer = feedbackImporter();
    expect(Importer.definition.propertySchemas).toEqual({ feedback });
    expect(Importer.toManifest().propertySchemas).toEqual({ feedback });
    const plain = KnowledgeImporter({ id: 'plain', label: 'Plain' });
    expect(plain.definition.propertySchemas).toEqual({});
    expect(plain.toManifest()).not.toHaveProperty('propertySchemas');
  });

  it('refuses a bad schema at definition, naming the importer and its path', () => {
    expect(() => feedbackImporter({ feedback: { types: { 'Bad Key': {} } } })).toThrow(
      KnowledgeSequenceSchemaInvalidError,
    );
    expect(() => feedbackImporter({ feedback: { types: { 'Bad Key': {} } } })).toThrow(
      /Importer "feedback".*propertySchemas\.feedback\.types\.Bad Key/,
    );
    expect(() => feedbackImporter({ 'Bad Name': feedback })).toThrow(/propertySchemas\.Bad Name/);
    expect(() => feedbackImporter({ 'slack/feedback': feedback })).toThrow(/propertySchemas\.slack\/feedback/);
  });

  it('saves an importer schema at run start as <importer id>/<name> and writes typed items with no config', async () => {
    const Importer = feedbackImporter();
    const knowledge = new Knowledge({
      storage: new InMemoryStore(),
      scopes: { 'docs:$orgId': {} },
      importers: [new Importer({ id: 'b1', target: 'docs:acme#crm' })],
    });
    expect(await knowledge.schema('feedback/feedback')).toBeNull();
    const run = await knowledge.importers!.run('b1');
    expect(await knowledge.schema('feedback/feedback')).toEqual(feedback);
    expect(await knowledge.schema('feedback')).toBeNull();
    expect(run).toMatchObject({
      outcome: 'succeeded',
      counts: { items: { created: 1, refused: 1 } },
      refused: [{ sourceId: 'feedback', externalId: 'f2', reason: 'invalid' }],
    });
    expect(await storedSequence(knowledge)).toEqual({ itemSchema: 'feedback/feedback', items: ['f1'] });
  });

  it('keeps a config schema of the same name apart from the importer one', async () => {
    const loose = { description: 'Anything goes.' };
    const Importer = feedbackImporter();
    const knowledge = new Knowledge({
      storage: new InMemoryStore(),
      scopes: { 'docs:$orgId': {} },
      propertySchemas: { feedback: loose },
      importers: [new Importer({ id: 'b1', target: 'docs:acme#crm' })],
    });
    await knowledge.importers!.run('b1');
    expect(await knowledge.schema('feedback')).toEqual(loose);
    expect(await knowledge.schema('feedback/feedback')).toEqual(feedback);
    expect(await storedSequence(knowledge)).toEqual({ itemSchema: 'feedback/feedback', items: ['f1'] });
  });

  it('keeps two importers that declare one name apart', async () => {
    const First = feedbackImporter();
    const knowledge = new Knowledge({
      storage: new InMemoryStore(),
      scopes: { 'docs:$orgId': {} },
      importers: [
        new First({ id: 'b1', target: 'docs:acme#crm' }),
        new otherImporter({ id: 'b2', target: 'docs:acme#x' }),
      ],
    });
    await knowledge.importers!.run('b1');
    await knowledge.importers!.run('b2');
    expect(await knowledge.schema('feedback/feedback')).toEqual(feedback);
    expect(await knowledge.schema('other/feedback')).toEqual(other);
  });

  it('after a rollback stops declaring a schema, the config schema of that name wins again', async () => {
    const loose = { description: 'Anything goes.' };
    const storage = new InMemoryStore();
    const v2 = feedbackImporter(); // declares the strict schema
    const v1 = feedbackImporter({}); // the rolled-back version declares nothing
    const upgraded = new Knowledge({
      storage,
      scopes: { 'docs:$orgId': {} },
      propertySchemas: { feedback: loose },
      importers: [new v2({ id: 'b1', target: 'docs:acme#crm' })],
    });
    const run2 = await upgraded.importers!.run('b1');
    expect(run2).toMatchObject({ counts: { items: { created: 1, refused: 1 } } });
    expect(await storedSequence(upgraded)).toEqual({ itemSchema: 'feedback/feedback', items: ['f1'] });
    // Rolled back: the importer no longer declares the schema; the store keeps it for old references.
    const rolledBack = new Knowledge({
      storage,
      scopes: { 'docs:$orgId': {} },
      propertySchemas: { feedback: loose },
      importers: [new v1({ id: 'b1', target: 'docs:acme#crm' })],
    });
    const run1 = await rolledBack.importers!.run('b1');
    expect(await rolledBack.schema('feedback/feedback')).toEqual(feedback);
    expect(run1).toMatchObject({ counts: { items: { created: 1, refused: 0 } } });
    expect(await storedSequence(rolledBack)).toEqual({ itemSchema: 'feedback', items: ['f1', 'f2'] });
  });

  it('lets an importer name a flat config schema it does not declare', async () => {
    const Importer = feedbackImporter({});
    const knowledge = new Knowledge({
      storage: new InMemoryStore(),
      scopes: { 'docs:$orgId': {} },
      propertySchemas: { feedback },
      importers: [new Importer({ id: 'b1', target: 'docs:acme#crm' })],
    });
    await knowledge.importers!.run('b1');
    expect(await storedSequence(knowledge)).toEqual({ itemSchema: 'feedback', items: ['f1'] });
  });

  it('takes <importer id>/<name> as a sequence itemSchema, but not as a config name', () => {
    for (const name of ['message', 'slack/message', 'slack-2/msg_1'])
      expect(() => checkKnowledgeSchemaRef(name)).not.toThrow();
    for (const name of ['slack/', '/message', 'a/b/c', 'Slack/message', '1slack/message'])
      expect(() => checkKnowledgeSchemaRef(name)).toThrow(KnowledgeSequenceSchemaInvalidError);
    expect(
      () => new Knowledge({ storage: new InMemoryStore(), scopes: {}, propertySchemas: { 'slack/message': feedback } }),
    ).toThrow(/propertySchemas\.slack\/message/);
  });
});

import { describe, expect, it } from 'vitest';
import { InMemoryStore } from '../../storage';
import { KnowledgeSequenceSchemaInvalidError } from '../../storage/domains/knowledge';
import { Knowledge } from '../index';
import { KnowledgeImporter, KnowledgeImporterDefinitionError } from './define';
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

async function storedItems(knowledge: Knowledge) {
  const storage = await knowledge.getStorage();
  const [scope] = await storage.getScopesByAddress(['docs:acme']);
  const page = await storage.getPageByPath({ scopeId: scope!.id, path: ['crm', 'feedback'], read: 'all' });
  if (!page) return [];
  const { items } = await storage.sequences!.listItems({ sequenceId: page.id, read: 'all' as never, limit: 10 });
  return items.map(item => item.externalId);
}

describe('importer property schemas', () => {
  it('puts declared schemas on the definition and the manifest', () => {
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
  });

  it('writes typed items with no config schema, and refuses items that break it', async () => {
    const Importer = feedbackImporter();
    const knowledge = new Knowledge({
      storage: new InMemoryStore(),
      scopes: { 'docs:$orgId': {} },
      importers: [new Importer({ id: 'b1', target: 'docs:acme#crm' })],
    });
    expect(await knowledge.schema('feedback')).toEqual(feedback);
    const run = await knowledge.importers!.run('b1');
    expect(run).toMatchObject({
      outcome: 'succeeded',
      counts: { items: { created: 1, refused: 1 } },
      refused: [{ sourceId: 'feedback', externalId: 'f2', reason: 'invalid' }],
    });
    expect(await storedItems(knowledge)).toEqual(['f1']);
  });

  it('lets config win over an importer schema of the same name', async () => {
    const loose = { description: 'Anything goes.' };
    const Importer = feedbackImporter();
    const knowledge = new Knowledge({
      storage: new InMemoryStore(),
      scopes: { 'docs:$orgId': {} },
      propertySchemas: { feedback: loose },
      importers: [new Importer({ id: 'b1', target: 'docs:acme#crm' })],
    });
    expect(await knowledge.schema('feedback')).toEqual(loose);
    await knowledge.importers!.run('b1');
    expect((await storedItems(knowledge)).sort()).toEqual(['f1', 'f2']);
  });

  it('takes the same schema from two importers, and refuses two that differ', () => {
    const First = feedbackImporter();
    const Same = class extends KnowledgeImporter({ id: 'same', label: 'Same', propertySchemas: { feedback } }) {
      async import() {}
    };
    const Other = class extends KnowledgeImporter({
      id: 'other',
      label: 'Other',
      propertySchemas: { feedback: { description: 'Something else.' } },
    }) {
      async import() {}
    };
    const make = (second: typeof Same) => () =>
      new Knowledge({
        storage: new InMemoryStore(),
        scopes: { 'docs:$orgId': {} },
        importers: [new First({ id: 'b1', target: 'docs:acme#crm' }), new second({ id: 'b2', target: 'docs:acme#x' })],
      });
    expect(make(Same)).not.toThrow();
    expect(make(Other)).toThrow(KnowledgeImporterDefinitionError);
    expect(make(Other)).toThrow(/Importers "feedback" and "other" declare different property schemas named "feedback"/);
  });

  it('lets config settle a clash between two importers', () => {
    const First = feedbackImporter();
    const Other = class extends KnowledgeImporter({
      id: 'other',
      label: 'Other',
      propertySchemas: { feedback: { description: 'Something else.' } },
    }) {
      async import() {}
    };
    expect(
      () =>
        new Knowledge({
          storage: new InMemoryStore(),
          scopes: { 'docs:$orgId': {} },
          propertySchemas: { feedback },
          importers: [new First({ id: 'b1', target: 'docs:acme#crm' }), new Other({ id: 'b2', target: 'docs:acme#x' })],
        }),
    ).not.toThrow();
  });
});

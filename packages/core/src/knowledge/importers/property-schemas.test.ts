import { describe, expect, it } from 'vitest';
import { InMemoryStore } from '../../storage';
import {
  checkKnowledgeSchemaRef,
  checkKnowledgeSchemas,
  KnowledgeSequenceSchemaInvalidError,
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
  it('resolves qualified schemas supplied by a host without an importer instance', async () => {
    const knowledge = new Knowledge({
      storage: new InMemoryStore(),
      scopes: { 'docs:$orgId': {} },
      propertySchemas: { 'feedback/feedback': feedback, feedback: other },
    });
    expect(await knowledge.itemSchema('feedback/feedback')).toMatchObject({ resolved: feedback });
    expect(await knowledge.itemSchema('feedback')).toMatchObject({ resolved: other });
    expect(() => new Knowledge({ scopes: {}, propertySchemas: { 'feedback/extra/feedback': feedback } })).toThrow(
      KnowledgeSequenceSchemaInvalidError,
    );
    expect(
      () => new Knowledge({ scopes: {}, propertySchemas: { 'feedback/feedback': { types: { 'Bad Key': {} } } } }),
    ).toThrow(/propertySchemas\.feedback\/feedback\.types\.Bad Key/);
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

  it('stores an importer schema as <importer id>/<name> and writes typed items with no config', async () => {
    const Importer = feedbackImporter();
    const knowledge = new Knowledge({
      storage: new InMemoryStore(),
      scopes: { 'docs:$orgId': {} },
      importers: [new Importer({ id: 'b1', target: 'docs:acme#crm' })],
    });
    expect(await knowledge.schema('feedback/feedback')).toEqual(feedback);
    expect(await knowledge.schema('feedback')).toBeNull();
    const run = await knowledge.importers!.run('b1');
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
    expect(await knowledge.schema('feedback')).toEqual(loose);
    expect(await knowledge.schema('feedback/feedback')).toEqual(feedback);
    await knowledge.importers!.run('b1');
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
    expect(await knowledge.schema('feedback/feedback')).toEqual(feedback);
    expect(await knowledge.schema('other/feedback')).toEqual(other);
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
    expect(() => checkKnowledgeSchemas({ 'slack/message': feedback })).toThrow(/propertySchemas\.slack\/message/);
  });
});

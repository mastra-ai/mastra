import { describe, expect, it, vi } from 'vitest';
import { InMemoryStore } from '../../storage';
import {
  checkKnowledgeSchemaRef,
  KnowledgeSequenceSchemaInvalidError,
  KnowledgeUnsupportedCapabilityError,
  planKnowledgeImporterSchemas,
} from '../../storage/domains/knowledge';
import { Knowledge } from '../index';
import { KnowledgeSchemaRuntime } from '../schema-runtime';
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

describe('reviewed importer registrations', () => {
  const reviewed = { ...feedback, strict: true, revision: 'r1' };
  it('installs once, retains distinct qualified identities and reopens without the importer', async () => {
    const storage = new InMemoryStore();
    const store = await new Knowledge({ storage, scopes: {} }).getStorage();
    const Importer = feedbackImporter({ feedback: reviewed });
    expect(Importer.toManifest().propertySchemas).toEqual({ feedback: reviewed });
    const runtime = () =>
      new KnowledgeSchemaRuntime(
        {},
        async () => store,
        () => {},
      );
    for (const importer of ['feedback', 'other']) {
      const name = `${importer}/feedback`;
      expect(
        (await store.saveImporterSchemas({ importer, propertySchemas: Importer.definition.propertySchemas })).saved,
      ).toEqual([name]);
      expect(
        (
          await store.saveImporterSchemas({
            importer,
            propertySchemas: { feedback: { revision: 'r1', strict: true, ...feedback } },
          })
        ).saved,
      ).toEqual([]);
      const { binding } = await runtime().record(name, 'bug', { protected: true });
      expect(binding.typeId).toBe(`${name}:bug`);
      expect((await store.getSchemas())[name]).toMatchObject({
        version: 1,
        fingerprint: binding.fingerprint,
        revision: 'r1',
        strict: true,
      });
      expect(await new Knowledge({ storage, scopes: {} }).schema(name)).toEqual(reviewed);
      expect((await runtime().record(name, 'bug', { binding })).binding).toEqual(binding);
    }
    expect(() => feedbackImporter({ 'feedback/feedback': reviewed })).toThrow();
  });

  it('rejects a whole conflicting installation without rewriting existing definitions', async () => {
    const store = await new Knowledge({ storage: new InMemoryStore(), scopes: {} }).getStorage();
    const importer = 'feedback';
    await store.saveImporterSchemas({ importer, propertySchemas: { feedback: reviewed, legacy: feedback } });
    const original = await store.getSchemas();
    for (const change of [{ feedback: { ...reviewed, strict: false } }, { legacy: { ...feedback, strict: true } }]) {
      await expect(
        store.saveImporterSchemas({ importer, propertySchemas: { extra: other, ...change } }),
      ).rejects.toThrow(/strict/);
      expect(await store.getSchemas()).toEqual(original);
    }
  });

  it('refuses unknown registration versions and modified fingerprints even with a warm cache', async () => {
    const store = await new Knowledge({ storage: new InMemoryStore(), scopes: {} }).getStorage();
    const name = 'feedback/feedback';
    await store.saveImporterSchemas({ importer: 'feedback', propertySchemas: { feedback: reviewed } });
    const runtime = new KnowledgeSchemaRuntime(
      {},
      async () => store,
      () => {},
    );
    expect(await runtime.schema(name)).toEqual(reviewed);
    const { binding } = await runtime.record(name, 'bug');
    for (const change of [{ version: 2 }, { fingerprint: 'changed' }, { strict: false }]) {
      const invalid = { ...reviewed, version: 1, fingerprint: binding.fingerprint, ...change };
      await store.sequences!.saveImporterSchemas!({ importer: 'feedback', plan: () => ({ feedback: invalid }) });
      await expect(runtime.record(name, 'bug', { binding })).rejects.toThrow(/version or invalid/);
      await expect(
        store.saveImporterSchemas({ importer: 'feedback', propertySchemas: { feedback: reviewed } }),
      ).rejects.toThrow(/version or invalid/);
    }
  });
});

describe('changes to a saved importer schema', () => {
  type Schema = Parameters<typeof planKnowledgeImporterSchemas>[0]['declared'][string];
  type Fields = NonNullable<Schema['propertiesSchema']>;
  const fields: Fields = {
    type: 'object',
    properties: { env: { type: 'string', enum: ['prod', 'dev'] }, note: { type: 'string' } },
    required: ['env'],
  };
  const added: Fields = { ...fields, properties: { ...fields.properties, region: { type: 'string' } } };
  const optional: Fields = { type: 'object', properties: { note: { type: 'string' } } };
  const at = {
    type: (propertiesSchema?: Fields): Schema => ({
      types: { deploy: { ...(propertiesSchema && { propertiesSchema }) } },
    }),
    'untyped items': (propertiesSchema?: Fields): Schema => ({ ...(propertiesSchema && { propertiesSchema }) }),
  };
  const flags = { flexible: {}, strict: { strict: true }, revisioned: { strict: true, revision: 'r1' } };

  it('checks revision history after another writer switches away and back between passes', async () => {
    const store = await new Knowledge({ storage: new InMemoryStore(), scopes: {} }).getStorage();
    const save = (revision: string, propertiesSchema: Fields) =>
      store.saveImporterSchemas({
        importer: 'feed',
        propertySchemas: { slack: { strict: true, revision, propertiesSchema } },
      });
    await save('r1', fields);
    const original = await store.getSchemas();
    const sequences = store.sequences!;
    const locked = sequences.saveImporterSchemas.bind(sequences);
    let passes = 0;
    const spy = vi.spyOn(sequences, 'saveImporterSchemas').mockImplementation(async input => {
      if (++passes === 2) {
        spy.mockRestore();
        await save('r2', optional);
        await save('r1', fields);
        expect(await store.getSchemas()).toEqual(original);
      }
      return locked(input);
    });
    await expect(save('r2', fields)).rejects.toThrow(/"r2" already names another definition/);
    expect(passes).toBe(2);
    expect(await store.getSchemas()).toEqual(original);
  });

  describe.each(Object.keys(flags) as (keyof typeof flags)[])('%s', flag => {
    const schema = (place: keyof typeof at, value?: Fields): Schema => ({ ...at[place](value), ...flags[flag] });
    /** Saves `from`, then declares `to`; returns the definition stored after it. */
    async function save(from: Schema, to: Schema) {
      const store = await new Knowledge({ storage: new InMemoryStore(), scopes: {} }).getStorage();
      await store.saveImporterSchemas({ importer: 'feed', propertySchemas: { slack: from } });
      const original = await store.getSchemas();
      const result = store.saveImporterSchemas({ importer: 'feed', propertySchemas: { slack: to } });
      const runtime = () =>
        new KnowledgeSchemaRuntime(
          {},
          async () => store,
          () => {},
        );
      return {
        result,
        original,
        stored: () => store.getSchemas(),
        resolved: () => runtime().schema('feed/slack'),
        sensitive: () => runtime().sensitiveItemTypes(),
      };
    }

    it.each(['type', 'untyped items'] as const)('adds optional fields: %s', async place => {
      for (const [from, to] of [
        [fields, added],
        [undefined, optional],
      ]) {
        const saved = await save(schema(place, from), schema(place, to));
        expect((await saved.result).saved).toEqual(['feed/slack']);
        expect(await saved.resolved()).toEqual(schema(place, to));
      }
    });

    it.each(['type', 'untyped items'] as const)(
      'keeps optional fields that a later declaration leaves out: %s',
      async place => {
        for (const [from, to] of [
          [added, fields],
          [optional, undefined],
        ]) {
          const saved = await save(schema(place, from), schema(place, to));
          expect((await saved.result).saved).toEqual([]);
          expect(await saved.stored()).toEqual(saved.original);
        }
      },
    );

    it('keeps a type sensitive when a later declaration leaves the mark out', async () => {
      const deploy = (sensitive: boolean, propertiesSchema: Fields): Schema => ({
        types: { deploy: { propertiesSchema, ...(sensitive && { sensitive: true }) } },
        ...flags[flag],
      });
      const older = await save(deploy(true, fields), deploy(false, fields));
      await older.result;
      expect(await older.stored()).toEqual(older.original);
      expect(await older.sensitive()).toEqual(['deploy']);

      const grown = await save(deploy(true, fields), deploy(false, added));
      await grown.result;
      expect(await grown.resolved()).toEqual(deploy(true, added));
      expect(await grown.sensitive()).toEqual(['deploy']);

      const marked = await save(deploy(false, fields), deploy(true, fields));
      await marked.result;
      expect(await marked.sensitive()).toEqual(['deploy']);
    });

    it('keeps a type sensitive under another revision, also when the revision drops the type', async () => {
      const deploy = { deploy: { propertiesSchema: fields, sensitive: true } } satisfies Schema['types'];
      const required = { ...added, required: ['env', 'region'] };
      const unmarked = await save(
        { types: deploy, ...flags[flag] },
        { types: { deploy: { propertiesSchema: required } }, ...flags[flag], revision: 'r2' },
      );
      await unmarked.result;
      expect((await unmarked.resolved())?.types).toEqual({ deploy: { propertiesSchema: required, sensitive: true } });
      expect(await unmarked.sensitive()).toEqual(['deploy']);

      const dropped = await save(
        { types: deploy, ...flags[flag] },
        { types: { note: { propertiesSchema: fields } }, ...flags[flag], revision: 'r2' },
      );
      await dropped.result;
      expect(await dropped.sensitive()).toEqual(['deploy']);
    });

    it('keeps the mark of a type without properties that a strict revision drops', async () => {
      if (flags[flag].strict) return;
      const { result, resolved, sensitive } = await save(
        { types: { deploy: { propertiesSchema: fields }, secret: { sensitive: true } }, ...flags[flag] },
        { types: { deploy: { propertiesSchema: fields } }, strict: true, revision: 'r2' },
      );
      await result;
      expect((await resolved())?.types?.secret).toEqual({ sensitive: true });
      expect(await sensitive()).toEqual(['secret']);
    });

    it.each(['type', 'untyped items'] as const)('refuses any other change and saves nothing: %s', async place => {
      const { env, note } = fields.properties;
      const changes: Record<string, Fields | undefined> = {
        'a required field added': { ...added, required: ['env', 'region'] },
        'a field made required': { ...fields, required: ['env', 'note'] },
        'a field made optional': { ...fields, required: [] },
        'a field given another type': { ...fields, properties: { env: env!, note: { type: 'number' } } },
        'an allowed value added': {
          ...fields,
          properties: { env: { type: 'string', enum: ['prod', 'dev', 'qa'] }, note: note! },
        },
        'a required field left out': optional,
        'every field left out': undefined,
      };
      for (const [change, to] of Object.entries(changes)) {
        const saved = await save(schema(place, fields), schema(place, to));
        await expect(saved.result, change).rejects.toThrow(KnowledgeSequenceSchemaInvalidError);
        expect(await saved.stored(), change).toEqual(saved.original);
      }
      const first = await save(schema(place), schema(place, fields));
      await expect(first.result).rejects.toThrow(KnowledgeSequenceSchemaInvalidError);
    });
  });
});

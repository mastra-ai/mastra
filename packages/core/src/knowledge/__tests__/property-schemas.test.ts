import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryStore } from '../../storage';
import { KnowledgeSequenceSchemaInvalidError } from '../../storage/domains/knowledge';
import { Knowledge } from '../index';
import { KNOWLEDGE_STORE_SCHEMAS_TTL_MS } from '../schema-runtime';

const slack = {
  description: 'A Slack message.',
  propertiesSchema: { type: 'object' as const, properties: { channel: { type: 'string' as const } } },
  types: { 'bot-message': { label: 'Bot message' } },
};
const deploy = { types: { deploy: { label: 'Deploy' } } };

async function withStoreSchemas(stored: Record<string, unknown>) {
  const storage = new InMemoryStore();
  const store = (await storage.getStore('knowledge'))!;
  const getSchemas = vi.spyOn(store, 'getSchemas').mockResolvedValue(stored);
  const knowledge = new Knowledge({ id: 'kb', storage, scopes: {}, propertySchemas: { 'slack-message': slack } });
  const warn = vi.spyOn(knowledge['logger'], 'warn');
  return { knowledge, getSchemas, warn };
}

describe('Knowledge property schemas', () => {
  afterEach(() => vi.useRealTimers());

  it('resolves config schemas by name, and null for an unknown name', async () => {
    const knowledge = new Knowledge({
      id: 'kb',
      storage: new InMemoryStore(),
      scopes: {},
      propertySchemas: { 'slack-message': slack },
    });
    expect(await knowledge.schema('slack-message')).toEqual(slack);
    expect(await knowledge.schema('nope')).toBeNull();
    expect(await knowledge.itemSchema('slack-message')).toEqual({
      name: 'slack-message',
      resolved: slack,
      schemaMissing: false,
    });
    expect(await knowledge.itemSchema('nope')).toEqual({ name: 'nope', resolved: null, schemaMissing: true });
    expect(await knowledge.itemSchema(null)).toBeNull();
  });

  it('refuses a bad schema or name at construction, naming its config path', () => {
    const make = (propertySchemas: Record<string, unknown>) => () =>
      new Knowledge({ id: 'kb', scopes: {}, propertySchemas: propertySchemas as never });
    expect(make({ 'slack-message': { types: { 'Bad Key': {} } } })).toThrow(KnowledgeSequenceSchemaInvalidError);
    expect(make({ 'slack-message': { types: { 'Bad Key': {} } } })).toThrow(
      /propertySchemas\.slack-message\.types\.Bad Key/,
    );
    expect(make({ 'Slack Message': {} })).toThrow(/propertySchemas\.Slack Message/);
    expect(make({ 'slack-message': { itemTypes: {} } })).toThrow(KnowledgeSequenceSchemaInvalidError);
  });

  it("merges the store's schemas under config's: config wins per name", async () => {
    const { knowledge } = await withStoreSchemas({ 'slack-message': deploy, deploys: deploy });
    expect(await knowledge.schema('slack-message')).toEqual(slack);
    expect(await knowledge.schema('deploys')).toEqual(deploy);
  });

  it('skips an invalid store entry with one warning, and the rest still resolve', async () => {
    const { knowledge, warn } = await withStoreSchemas({
      deploys: deploy,
      broken: { types: { 'Bad Key': {} } },
      'Bad Name': deploy,
    });
    expect(await knowledge.schema('deploys')).toEqual(deploy);
    expect(await knowledge.schema('broken')).toBeNull();
    expect(await knowledge.schema('Bad Name')).toBeNull();
    const skipped = warn.mock.calls.map(([message]) => String(message));
    expect(skipped).toHaveLength(2);
    expect(skipped[0]).toContain('"broken"');
    expect(skipped[1]).toContain('"Bad Name"');
  });

  it("reuses the store's answer inside the window, and reads again after it", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { knowledge, getSchemas } = await withStoreSchemas({ deploys: deploy });
    await knowledge.schema('deploys');
    await knowledge.schema('other');
    expect(getSchemas).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(KNOWLEDGE_STORE_SCHEMAS_TTL_MS);
    await knowledge.schema('deploys');
    expect(getSchemas).toHaveBeenCalledTimes(2);
  });

  it("doesn't ask the store for a name config declares", async () => {
    const { knowledge, getSchemas } = await withStoreSchemas({});
    await knowledge.schema('slack-message');
    expect(getSchemas).not.toHaveBeenCalled();
  });
});

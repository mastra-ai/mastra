import { describe, expect, it } from 'vitest';
import type { KnowledgePropertySchema, KnowledgeSequencePropertySchema } from './schemas';
import { riskyKnowledgeSchemaChanges } from './schemas';

type Properties = Record<string, KnowledgeSequencePropertySchema>;
const fields = (properties: Properties, required?: string[]) => ({
  type: 'object' as const,
  properties,
  ...(required && { required }),
});
const env: KnowledgeSequencePropertySchema = { type: 'string', enum: ['prod', 'staging'] };
const tags: KnowledgeSequencePropertySchema = { type: 'array', items: { type: 'string' }, maxItems: 5 };
const deploy = fields({ env, tags, note: { type: 'string' } }, ['env']);
const schema = (over: Partial<KnowledgePropertySchema> = {}, properties = deploy): KnowledgePropertySchema => ({
  description: 'Deploys',
  types: { deploy: { label: 'Deploy', propertiesSchema: properties } },
  ...over,
});
const changed = (over: Properties, required = ['env']) =>
  schema({}, fields({ ...deploy.properties, ...over }, required));
const risky = (after: KnowledgePropertySchema, before = schema()) => riskyKnowledgeSchemaChanges(before, after);

describe('risky property schema changes', () => {
  it.each([
    ['the same definition', schema()],
    ['a new label and description', schema({ description: 'New', types: { deploy: { propertiesSchema: deploy } } })],
    ['a new type', schema({ types: { ...schema().types, rollback: { propertiesSchema: fields({ env }, ['env']) } } })],
    ['a new optional property', changed({ region: { type: 'string' } })],
    ['a required property that becomes optional', changed({}, [])],
    ['a property description', changed({ note: { type: 'string', description: 'Why' } })],
    ['more allowed values', changed({ env: { type: 'string', enum: ['staging', 'prod', 'dev'] } })],
    ['any value allowed', changed({ env: { type: 'string' } })],
    ['a higher list limit', changed({ tags: { ...tags, maxItems: 6 } })],
    ['no list limit', changed({ tags: { type: 'array', items: { type: 'string' } } })],
    ['a first list of optional properties', schema({ propertiesSchema: fields({ env }) })],
    ['a new revision label', schema({ revision: 'r2' })],
  ])('finds none in %s', (_, after) => {
    expect(risky(after)).toEqual([]);
  });

  it.each([
    [
      'a new required property',
      changed({ region: { type: 'string' } }, ['env', 'region']),
      /types\.deploy.*region.*required/,
    ],
    ['an optional property that becomes required', changed({}, ['env', 'note']), /types\.deploy.*note.*required/],
    ['a changed type', changed({ note: { type: 'number' } }), /types\.deploy.*note.*type/],
    ['a changed list item type', changed({ tags: { type: 'array', items: { type: 'number' } } }), /tags.*type/],
    ['fewer allowed values', changed({ env: { type: 'string', enum: ['prod'] } }), /env.*values/],
    ['first allowed values', changed({ note: { type: 'string', enum: ['a'] } }), /note.*values/],
    ['a lower list limit', changed({ tags: { ...tags, maxItems: 4 } }), /tags.*items/],
    ['a removed property', schema({}, fields({ env, tags }, ['env'])), /note.*removed/],
    ['a removed property list', schema({ types: { deploy: {} } }), /types\.deploy.*removed/],
    ['a removed type', schema({ types: {} }), /types\.deploy.*removed/],
    ['a first list with a required property', schema({ propertiesSchema: fields({ env }, ['env']) }), /env.*required/],
    ['a new strictness', schema({ strict: true }), /strict/],
    [
      'a type that becomes sensitive',
      schema({ types: { deploy: { propertiesSchema: deploy, sensitive: true } } }),
      /sensitive/,
    ],
  ])('names %s', (_, after, message) => {
    expect(risky(after)).toEqual([expect.stringMatching(message)]);
  });

  it('names a new sensitive type', () => {
    expect(risky({ types: { secret: { sensitive: true } } }, {})).toEqual([
      'types.secret is newly declared as sensitive',
    ]);
  });

  it('does not warn about a new sensitive type on a strict schema', () => {
    const before = schema({ strict: true });
    const types = { ...before.types, secret: { sensitive: true, propertiesSchema: deploy } };
    expect(risky({ ...before, types }, before)).toEqual([]);
  });

  it('names a type that is no longer sensitive', () => {
    const before = schema({ types: { deploy: { propertiesSchema: deploy, sensitive: true } } });
    expect(risky(schema(), before)).toEqual([expect.stringMatching(/types\.deploy.*sensitive/)]);
  });
});

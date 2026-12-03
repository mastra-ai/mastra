import { describe, expect, it } from 'vitest';
import {
  checkKnowledgeProperties,
  checkKnowledgeSchema,
  checkKnowledgeSchemas,
  KnowledgeSequenceItemPropertiesError,
  KnowledgeSequenceSchemaInvalidError,
  knowledgePropertiesSchemaFor,
} from './schemas';
import type { KnowledgePropertySchema } from './schemas';

const channel = {
  type: 'object' as const,
  properties: { channel: { type: 'string' as const } },
  required: ['channel'],
};
const deploy = {
  type: 'object' as const,
  properties: { env: { type: 'string' as const, enum: ['staging', 'production'] } },
  required: ['env'],
};
const slack: KnowledgePropertySchema = {
  description: 'A Slack message',
  propertiesSchema: channel,
  types: { deploy: { label: 'Deploy', propertiesSchema: deploy }, note: { label: 'Note' } },
};

function refusal(run: () => unknown): { path: string } {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(KnowledgeSequenceSchemaInvalidError);
    return error as { path: string };
  }
  throw new Error('expected a schema refusal');
}

describe('checkKnowledgeSchema', () => {
  it('returns a valid schema with absent parts left out', () => {
    expect(checkKnowledgeSchema(slack)).toEqual(slack);
    expect(checkKnowledgeSchema({})).toEqual({});
    expect(checkKnowledgeSchema({ propertiesSchema: null, types: null })).toEqual({});
  });

  it('refuses a bad schema, naming where under the given path', () => {
    const manyProps = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`p${i}`, { type: 'string' }]));
    const manyTypes = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`t${i}`, {}]));
    const hugeTypes = Object.fromEntries(
      Array.from({ length: 49 }, (_, i) => [`t${i}`, { description: 'x'.repeat(500), label: 'y'.repeat(80) }]),
    );
    const bigEnum = { type: 'object', properties: { e: { type: 'string', enum: ['x'.repeat(70 * 1024)] } } };
    const cases: [unknown, string][] = [
      [[], 'schema'],
      ['slack', 'schema'],
      [{ itemTypes: {} }, 'schema'],
      [{ description: 'x'.repeat(501) }, 'schema.description'],
      [{ description: 3 }, 'schema.description'],
      [{ propertiesSchema: { type: 'object', properties: manyProps } }, 'schema.propertiesSchema'],
      [{ types: { deploy: { propertiesSchema: { type: 'object', properties: manyProps } } } }, 'schema.types.deploy'],
      [{ types: manyTypes }, 'schema.types'],
      [{ types: { ...hugeTypes, big: { propertiesSchema: bigEnum } } }, 'schema.types'],
      [{ types: { 'Bad Key': {} } }, 'schema.types.Bad Key'],
      [{ types: { deploy: { label: 'x'.repeat(81) } } }, 'schema.types.deploy.label'],
      [{ types: { deploy: { description: 'x'.repeat(501) } } }, 'schema.types.deploy.description'],
      [{ types: [] }, 'schema.types'],
      [{ propertiesSchema: { type: 'array' } }, 'schema.propertiesSchema'],
      [{ propertiesSchema: { type: 'object', properties: { a: { type: 'object' } } } }, 'schema.propertiesSchema'],
      [
        { propertiesSchema: { type: 'object', properties: { a: { type: 'array', items: { type: 'boolean' } } } } },
        'schema.propertiesSchema',
      ],
      [
        {
          propertiesSchema: {
            type: 'object',
            properties: { a: { type: 'array', items: { type: 'string' }, maxItems: 1001 } },
          },
        },
        'schema.propertiesSchema',
      ],
      [{ propertiesSchema: { type: 'object', properties: { a: { type: 'string', enum: [1] } } } }, 'schema'],
      [{ propertiesSchema: { type: 'object', properties: { a: { type: 'string', enum: [] } } } }, 'schema'],
      [{ propertiesSchema: { type: 'object', properties: { a: { type: 'string' } }, required: ['b'] } }, 'schema'],
      [{ propertiesSchema: { type: 'object', properties: { a: { type: 'string', pattern: '.*' } } } }, 'schema'],
      [{ propertiesSchema: { type: 'object', properties: {}, $ref: '#' } }, 'schema'],
    ];
    for (const [input, path] of cases) {
      expect(refusal(() => checkKnowledgeSchema(input)).path.startsWith(path), JSON.stringify(input).slice(0, 80)).toBe(
        true,
      );
    }
  });

  it('refuses a non-plain schema object before reading any of its fields', () => {
    let reads = 0;
    const withGetter = Object.defineProperty({}, 'description', {
      enumerable: true,
      get: () => {
        reads++;
        return 'x';
      },
    });
    class Schema {
      description = 'x';
    }
    for (const input of [new Date(), new Map(), new Schema(), withGetter]) {
      expect(refusal(() => checkKnowledgeSchema(input)).path).toBe('schema');
    }
    expect(reads).toBe(0);
  });

  it('refuses a deeply nested schema with a schema error, not a stack overflow', () => {
    const nested = (depth: number) => {
      let value: Record<string, unknown> = {};
      for (let i = 0; i < depth; i++) value = { a: value };
      return value;
    };
    expect(
      refusal(() =>
        checkKnowledgeSchema({ propertiesSchema: { type: 'object', properties: { value: nested(4000) } } }),
      ).path.startsWith('schema.propertiesSchema'),
    ).toBe(true);
    expect(
      refusal(() => checkKnowledgeSchema({ types: { deploy: { propertiesSchema: nested(4000) } } })).path.startsWith(
        'schema.types',
      ),
    ).toBe(true);
  });
});

describe('checkKnowledgeSchemas', () => {
  it('checks every named schema and names a bad one by its config path', () => {
    expect(checkKnowledgeSchemas({ 'slack-message': slack, runbook: {} })).toEqual({
      'slack-message': slack,
      runbook: {},
    });
    expect(refusal(() => checkKnowledgeSchemas({ 'slack-message': { types: { 'Bad Key': {} } } })).path).toBe(
      'propertySchemas.slack-message.types.Bad Key',
    );
    expect(refusal(() => checkKnowledgeSchemas({ 'Slack Message': {} })).path).toBe('propertySchemas.Slack Message');
    expect(refusal(() => checkKnowledgeSchemas([])).path).toBe('propertySchemas');
    const many = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`s${i}`, {}]));
    expect(refusal(() => checkKnowledgeSchemas(many)).path).toBe('propertySchemas');
  });
});

describe('checkKnowledgeProperties', () => {
  it('picks the type schema, the untyped schema, or none', () => {
    expect(knowledgePropertiesSchemaFor(slack, 'deploy')).toBe(deploy);
    expect(knowledgePropertiesSchemaFor(slack, null)).toBe(channel);
    expect(knowledgePropertiesSchemaFor(slack, 'note')).toBeNull();
    expect(knowledgePropertiesSchemaFor(slack, 'undeclared')).toBeNull();
    expect(knowledgePropertiesSchemaFor(null, 'deploy')).toBeNull();
  });

  it('refuses properties that break the schema that applies', () => {
    expect(() =>
      checkKnowledgeProperties({ resolvedSchema: slack, type: 'deploy', properties: { env: 'dev' } }),
    ).toThrow(KnowledgeSequenceItemPropertiesError);
    expect(() => checkKnowledgeProperties({ resolvedSchema: slack, type: null, properties: {} })).toThrow(
      KnowledgeSequenceItemPropertiesError,
    );
    checkKnowledgeProperties({ resolvedSchema: slack, type: 'deploy', properties: { env: 'staging' } });
    checkKnowledgeProperties({ resolvedSchema: slack, type: 'undeclared', properties: { env: 3 } });
    checkKnowledgeProperties({ resolvedSchema: null, type: null, properties: { channel: 3 } });
  });
});

import type { JSONSchema7 } from 'json-schema';
import { describe, expect, it } from 'vitest';

import { toGeminiJSONSchema } from './google-schema';

const size = (value: unknown) => JSON.stringify(value).length;
const LONG = 'x'.repeat(20_000);
/** The most that conversion may add to a schema: repeated text, and a short note for each level. */
const ALLOWED = 160_000;

function nested(depth: number, leaf: object, wrap: (inner: object) => object) {
  let value = leaf;
  for (let i = 0; i < depth; i++) value = wrap(value);
  return { type: 'object', properties: { value } };
}

const convert = (schema: object) => toGeminiJSONSchema(schema as JSONSchema7) as any;

describe('Gemini schema conversion work and size', () => {
  it('serializes each property of a root union once', () => {
    const branches = Array.from({ length: 2000 }, (_, i) => ({
      type: 'object',
      properties: { value: { type: 'string', description: `Option ${i % 1000}` } },
      required: ['value'],
    }));
    const stringify = JSON.stringify;
    let calls = 0;
    let result: any;
    JSON.stringify = ((...args: Parameters<typeof stringify>) => {
      calls++;
      return stringify(...args);
    }) as typeof stringify;
    try {
      result = convert({ anyOf: branches });
    } finally {
      JSON.stringify = stringify;
    }
    expect(calls).toBeLessThanOrEqual(branches.length);
    expect(result.properties.value.anyOf).toEqual(branches.slice(0, 1000).map(branch => branch.properties.value));
    expect(result.required).toEqual(['value']);
  });

  it.each([
    ['if', (inner: object) => ({ if: inner })],
    ['then and else', (inner: object) => ({ if: { type: 'string' }, then: inner, else: { type: 'null' } })],
    ['contains', (inner: object) => ({ type: 'array', items: {}, contains: inner })],
    ['additionalProperties', (inner: object) => ({ type: 'object', additionalProperties: inner })],
  ])('does not repeat a long description at every level of nested %s', (_, wrap) => {
    const schema = nested(100, { type: 'string', description: LONG }, wrap);
    const result = convert(schema);
    expect(size(result)).toBeLessThan(size(schema) + ALLOWED);
    expect(size(result)).toBeGreaterThan(size(schema));
    expect(JSON.stringify(result)).toContain('omitted here because it is too large');
  });

  it('does not double the notes at every level of nested patternProperties', () => {
    const schema = nested(12, { type: 'string', description: 'A code.' }, inner => ({
      type: 'object',
      patternProperties: { '^a': inner },
    }));
    const result = convert(schema);
    expect(size(result)).toBeLessThan(size(schema) + ALLOWED);
    expect(JSON.stringify(result)).toContain('omitted here because it is too large');
  });

  it('does not copy a nested schema again for every reference into it', () => {
    const depth = 60;
    const schema = nested(depth, { type: 'string', description: LONG }, inner => ({
      type: 'object',
      properties: { child: inner },
    })) as any;
    let pointer = '#/properties/value';
    for (let i = 0; i < depth; i++) {
      schema.properties[`level${i}`] = { $ref: pointer };
      pointer += '/properties/child';
    }
    schema.properties.leaf = { $ref: pointer };
    const result = convert(schema);
    expect(size(result)).toBeLessThan(2 * size(schema) + ALLOWED);

    // Every level is still reachable, down to the long description.
    let node = result.properties.level0;
    const follow = (value: any) => (value.$ref ? result.definitions[value.$ref.split('/').pop()] : value);
    for (let i = 0; i < depth; i++) node = follow(node).properties.child;
    expect(follow(node).description).toBe(LONG);
  });

  it('keeps the fields of a large recursive tool that also has a reference to something other than a schema', () => {
    const result = convert({
      type: 'object',
      properties: {
        text: { type: 'string', description: 'x'.repeat(70_000) },
        again: { $ref: '#' },
        odd: { $ref: '#/properties' },
      },
    });
    const copy = result.definitions[result.properties.again.$ref.split('/').pop()];
    expect(Object.keys(copy.properties)).toEqual(['text', 'again', 'odd']);
  });

  it('does not copy nested values that are not schemas for every reference into them', () => {
    const depth = 60;
    let value: object = { text: LONG };
    for (let i = 0; i < depth; i++) value = { default: value };
    const properties: Record<string, object> = { value: { type: 'object', ...value } };
    let pointer = '#/properties/value';
    for (let i = 0; i < depth; i++) properties[`level${i}`] = { $ref: (pointer += '/default') };
    const schema = { type: 'object', properties };
    const result = convert(schema);
    expect(size(result)).toBeLessThan(2 * size(schema) + ALLOWED);
    expect(JSON.stringify(result.definitions)).toContain('omitted here because it is too large');
  });

  it('still quotes nested constraints of an ordinary tool in full', () => {
    const inner = { type: 'object', additionalProperties: { type: 'string', maxLength: 5 } };
    const result = convert(nested(1, inner, value => ({ type: 'object', additionalProperties: value })));
    expect(result.properties.value.description).toBe(
      `Every value in this object must be valid against ${JSON.stringify(inner)}.`,
    );
    expect(result.properties.value.additionalProperties.description).toBe(
      'Every value in this object must be valid against {"type":"string","maxLength":5}.',
    );
  });
});

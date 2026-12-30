import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { StandardSchemaWithJSON } from './standard-schema/standard-schema.types';
import { applyOpenAICompatToTools, applyOpenAICompatTransforms } from './standard-schema-compat';

const modelInfo = { provider: 'openai.chat', modelId: 'gpt-5.4-mini', supportsStructuredOutputs: false };
const schema = z.object({ q: z.string(), limit: z.number().optional() });

const sent = (processed: unknown) =>
  (processed as StandardSchemaWithJSON)['~standard'].jsonSchema.input({ target: 'draft-07' }) as Record<string, any>;

describe('applyOpenAICompatTransforms', () => {
  it('applies strict rules by default', () => {
    expect(sent(applyOpenAICompatTransforms(schema, modelInfo)).required).toEqual(['q', 'limit']);
  });

  it('keeps optional fields optional for a request that is not strict', () => {
    const result = sent(applyOpenAICompatTransforms(schema, modelInfo, { strict: false }));
    expect(result.required).toEqual(['q']);
    expect(result.properties.limit).toEqual({ type: 'number' });
  });
});

describe('applyOpenAICompatToTools', () => {
  it('passes the strict option to every tool', () => {
    const tools = applyOpenAICompatToTools({ search: { inputSchema: schema } }, modelInfo, { strict: false });
    expect(sent(tools!.search.inputSchema).required).toEqual(['q']);
    const strict = applyOpenAICompatToTools({ search: { inputSchema: schema } }, modelInfo);
    expect(sent(strict!.search.inputSchema).required).toEqual(['q', 'limit']);
  });
});

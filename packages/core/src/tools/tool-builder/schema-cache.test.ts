import { openai } from '@ai-sdk/openai-v6';
import { OpenAISchemaCompatLayer } from '@mastra/schema-compat';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { createTool } from '../../tools';
import { CoreToolBuilder } from './builder';

function countedTool(id: string, strict?: boolean) {
  const tool = createTool({
    id,
    strict,
    description: id,
    inputSchema: z.object({ query: z.string(), limit: z.number().optional() }),
    execute: async () => ({ ok: true }),
  });
  const schema = tool.inputSchema as any;
  const std = schema['~standard'];
  const counter = { calls: 0 };
  Object.defineProperty(schema, '~standard', {
    configurable: true,
    value: {
      ...std,
      jsonSchema: {
        ...std.jsonSchema,
        input: (o: any) => {
          counter.calls++;
          return std.jsonSchema.input(o);
        },
      },
    },
  });
  return { tool, counter };
}

const build = (tool: any, model?: any) =>
  new CoreToolBuilder({ originalTool: tool, options: { name: tool.id, model, logger: console as any } as any }).build();

describe('CoreToolBuilder input schema reuse (#32864)', () => {
  it('converts an unchanged tool schema once across repeated builds for the same model', () => {
    const { tool, counter } = countedTool('search');
    const model = openai('gpt-4o-mini');
    const first = build(tool, model);
    const afterFirst = counter.calls;
    expect(afterFirst).toBeGreaterThan(0);
    for (let i = 0; i < 5; i++) build(tool, model);
    expect(counter.calls).toBe(afterFirst);

    const again = build(tool, model);
    expect(again).not.toBe(first);
    expect((again.parameters as any).jsonSchema).toEqual((first.parameters as any).jsonSchema);
  });

  it('returns independent JSON Schema objects per build', () => {
    const { tool } = countedTool('isolated');
    const model = openai('gpt-4o-mini');
    const a = (build(tool, model).parameters as any).jsonSchema;
    a.properties.query.description = 'mutated';
    const b = (build(tool, model).parameters as any).jsonSchema;
    expect(b.properties.query.description).toBeUndefined();
  });

  it('does not reuse across different compat inputs', () => {
    const { tool } = countedTool('multi', true);
    const openaiJson = (build(tool, openai('gpt-4o-mini')).parameters as any).jsonSchema;
    const plainJson = (build(tool).parameters as any).jsonSchema;
    expect(plainJson).not.toEqual(openaiJson);
    expect((build(tool, openai('gpt-4o-mini')).parameters as any).jsonSchema).toEqual(openaiJson);
  });

  it('reuses the compat validation schema, keyed separately for strict: false tools', () => {
    const spy = vi.spyOn(OpenAISchemaCompatLayer.prototype, 'processToCompatSchema');
    const inputSchema = z.object({ query: z.string() });
    const strictTool = createTool({ id: 'v1', description: 'v1', inputSchema, execute: async () => ({}) });
    const looseTool = createTool({
      id: 'v2',
      description: 'v2',
      inputSchema,
      strict: false,
      execute: async () => ({}),
    });
    const model = openai('gpt-4o-mini');
    build(strictTool, model);
    const afterFirst = spy.mock.calls.length;
    for (let i = 0; i < 5; i++) build(strictTool, model);
    expect(spy.mock.calls.length).toBe(afterFirst);
    // A strict: false tool has no input compat layers, like a build without a model, but still validates with one.
    build(looseTool);
    build(looseTool, model);
    expect(spy.mock.calls.length).toBeGreaterThan(afterFirst);
    spy.mockRestore();
  });

  it('converts an unchanged tool output schema once across repeated builds', () => {
    const tool = createTool({
      id: 'out',
      description: 'out',
      inputSchema: z.object({ q: z.string() }),
      outputSchema: z.object({ r: z.string() }),
      execute: async () => ({ r: '' }),
    });
    const schema = tool.outputSchema as any;
    const std = schema['~standard'];
    let calls = 0;
    Object.defineProperty(schema, '~standard', {
      configurable: true,
      value: {
        ...std,
        jsonSchema: { ...std.jsonSchema, output: (o: any) => (calls++, std.jsonSchema.output(o)) },
      },
    });
    const model = openai('gpt-4o-mini');
    const first = build(tool, model).outputSchema as any;
    const afterFirst = calls;
    expect(afterFirst).toBeGreaterThan(0);
    first.properties.r.description = 'mutated';
    for (let i = 0; i < 5; i++) build(tool, model);
    expect(calls).toBe(afterFirst);
    expect((build(tool, model).outputSchema as any).properties.r.description).toBeUndefined();
  });

  it('reuses the conversion for a plain JSON Schema tool input', () => {
    const spy = vi.spyOn(OpenAISchemaCompatLayer.prototype, 'processToCompatSchema');
    const tool = {
      id: 'json',
      description: 'json',
      parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
      execute: async () => ({}),
    };
    const model = openai('gpt-4o-mini');
    const first = (build(tool, model).parameters as any).jsonSchema;
    const afterFirst = spy.mock.calls.length;
    expect(afterFirst).toBeGreaterThan(0);
    for (let i = 0; i < 5; i++) build(tool, model);
    expect(spy.mock.calls.length).toBe(afterFirst);
    expect((build(tool, model).parameters as any).jsonSchema).toEqual(first);
    spy.mockRestore();
  });
});

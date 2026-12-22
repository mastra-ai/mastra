import { openai } from '@ai-sdk/openai-v6';
import { describe, expect, it } from 'vitest';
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
});

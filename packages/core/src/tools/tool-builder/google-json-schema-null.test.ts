import { createGoogleGenerativeAI as createGoogleV6 } from '@ai-sdk/google-v6';
import { createGoogle as createGoogleV7 } from '@ai-sdk/google-v7';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Agent } from '../../agent';
import { createTool } from '../tool';

async function sentDeclaration(createGoogle: typeof createGoogleV6 | typeof createGoogleV7) {
  const sent: any[] = [];
  const google = createGoogle({
    apiKey: 'test',
    fetch: async (_url: unknown, init?: RequestInit) => {
      sent.push(JSON.parse(init!.body as string));
      return Response.json({
        candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      });
    },
  });
  const weather = createTool({
    id: 'weather',
    description: 'Get the weather',
    inputSchema: z.object({
      city: z.string().nullable(),
      payload: z.any(),
      nested: z.object({ payload: z.any() }),
      unit: z.enum(['c', 'f']).nullable(),
    }),
    execute: async () => ({ forecast: 'sunny' }),
  });
  const agent = new Agent({
    id: 'google-null',
    name: 'google-null',
    instructions: 'Answer briefly.',
    model: google('gemini-2.5-flash'),
    tools: { weather },
  });
  await agent.generate('Weather?', { autoResumeSuspendedTools: true });
  return sent[0].tools[0].functionDeclarations[0];
}

describe('nullable tool fields sent to Gemini (#33577)', () => {
  it('sends JSON Schema null unions with AI SDK 7', async () => {
    const { parametersJsonSchema } = await sentDeclaration(createGoogleV7);

    expect(JSON.stringify(parametersJsonSchema)).not.toContain('nullable');
    expect(parametersJsonSchema.properties).toMatchObject({
      city: { type: ['string', 'null'] },
      unit: { anyOf: [{ type: 'string', enum: ['c', 'f'] }, { type: 'null' }] },
      resumeData: { anyOf: expect.arrayContaining([{ type: 'null' }]) },
    });
    for (const field of [
      parametersJsonSchema.properties.suspendedToolCallId,
      parametersJsonSchema.properties.suspendedToolRunId,
    ]) {
      const types = field.anyOf?.map((branch: { type: string }) => branch.type) ?? field.type;
      expect(types).toEqual(expect.arrayContaining(['string', 'null']));
    }
  });

  it('keeps sending OpenAPI nullable with AI SDK 6', async () => {
    const { parameters } = await sentDeclaration(createGoogleV6);

    expect(JSON.stringify(parameters)).not.toContain('"null"');
    for (const key of ['city', 'unit', 'suspendedToolCallId', 'suspendedToolRunId', 'resumeData']) {
      expect(parameters.properties[key].nullable).toBe(true);
    }
  });

  for (const [sdk, createGoogle] of [
    [6, createGoogleV6],
    [7, createGoogleV7],
  ] as const) {
    it(`keeps arrays available for unrestricted fields with AI SDK ${sdk}`, async () => {
      const declaration = await sentDeclaration(createGoogle);
      const { properties } = declaration.parametersJsonSchema ?? declaration.parameters;
      for (const field of [properties.resumeData, properties.payload, properties.nested.properties.payload]) {
        expect(field.anyOf).toContainEqual({ type: 'array', items: {} });
      }
    });
  }
});

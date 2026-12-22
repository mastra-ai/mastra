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

describe('Gemini tool fields with automatic resume (#33577)', () => {
  for (const [sdk, createGoogle] of [
    [6, createGoogleV6],
    [7, createGoogleV7],
  ] as const) {
    it(`expresses null in the AI SDK ${sdk} dialect`, async () => {
      const declaration = await sentDeclaration(createGoogle);
      const schema = sdk === 7 ? declaration.parametersJsonSchema : declaration.parameters;
      const { city, unit, suspendedToolCallId, suspendedToolRunId, resumeData } = schema.properties;
      if (sdk === 7) expect(JSON.stringify(schema)).not.toContain('"nullable":true');
      for (const field of [city, unit, suspendedToolCallId, suspendedToolRunId, resumeData]) {
        if (sdk === 6) expect(field.nullable).toBe(true);
        else
          expect([field.type, ...(field.anyOf ?? []).map((branch: { type: string }) => branch.type)].flat()).toContain(
            'null',
          );
      }
      expect(unit.enum ?? unit.anyOf.find((branch: { enum?: string[] }) => branch.enum)?.enum).toEqual(['c', 'f']);
    });

    it(`keeps arrays available for unrestricted fields with AI SDK ${sdk}`, async () => {
      const declaration = await sentDeclaration(createGoogle);
      const { properties } = declaration.parametersJsonSchema ?? declaration.parameters;
      for (const field of [properties.resumeData, properties.payload, properties.nested.properties.payload]) {
        expect(field.anyOf).toContainEqual({ type: 'array', items: {} });
      }
    });
  }
});

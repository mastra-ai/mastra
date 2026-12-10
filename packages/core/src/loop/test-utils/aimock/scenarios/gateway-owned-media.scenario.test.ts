import { expect, it } from 'vitest';
import { z } from 'zod/v4';
import { MastraGateway } from '../../../../llm/model/gateways/mastra.js';
import { ModelRouterLanguageModel } from '../../../../llm/model/router.js';
import { createTool } from '../../../../tools';
import { describeForAllEngines, runLoopScenario, useLoopScenarioAimock } from '../aimock-scenario';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==';

describeForAllEngines('Gateway OpenRouter fallback preserves media returned by tools', engine => {
  const getMock = useLoopScenarioAimock();
  it('sends an image as tool content even when the user already supplied the same image', async () => {
    let executions = 0;
    const { output, requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      model: () =>
        new ModelRouterLanguageModel({ id: 'mastra/qwen/qwen3-235b-a22b', apiKey: 'mskv2_test' }, [
          new MastraGateway({ baseUrl: getMock().url, apiKey: 'mskv2_test' }),
        ]),
      prompt: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Compare my image with the image from lookup.' },
            { type: 'image', image: PNG, mimeType: 'image/png' },
          ],
        },
      ],
      tools: {
        lookup: createTool({
          id: 'lookup',
          description: 'Return the reference image',
          inputSchema: z.object({}),
          outputSchema: z.object({ image: z.string() }),
          execute: async () => {
            executions++;
            return { image: PNG };
          },
          toModelOutput: result => ({
            type: 'content',
            value: [{ type: 'media', mediaType: 'image/png', data: result.image }],
          }),
        }),
      },
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'image-call', name: 'lookup', arguments: {} }] },
        );
        llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'The images match.' });
      },
    });
    expect(await output.text).toBe('The images match.');
    expect(executions).toBe(1);
    expect(requests).toHaveLength(2);
    const messages = requests[1]!.body.messages as Array<{ role: string; tool_call_id?: string; content: unknown }>;
    const image = { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG}` } };
    expect(messages.find(message => message.role === 'user')?.content).toEqual(expect.arrayContaining([image]));
    expect(messages.find(message => message.role === 'tool' && message.tool_call_id === 'image-call')?.content).toEqual(
      [image],
    );
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelsDevGateway } from './models-dev.js';

describe('openai-compatible Gemini thought signatures (#33891)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ['cloudflare-ai-gateway', 'doGenerate'],
    ['cloudflareAiGateway', 'doGenerate'],
    ['cloudflare-ai-gateway', 'doStream'],
    ['cloudflareAiGateway', 'doStream'],
  ] as const)('sends back a thought signature stored under %s via %s', async (key, method) => {
    const requests: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: unknown, init?: { body?: string }) => {
        requests.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(
          JSON.stringify({
            id: 'x',
            object: 'chat.completion',
            created: 0,
            model: 'gemini-3.5-flash',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );

    const gateway = new ModelsDevGateway({
      'cloudflare-ai-gateway': {
        apiKeyEnvVar: 'CLOUDFLARE_API_TOKEN',
        name: 'Cloudflare AI Gateway',
        models: ['google-ai-studio/gemini-3.5-flash'],
        gateway: 'models.dev',
        url: 'https://gateway.example/compat',
      },
    });
    const model = await gateway.resolveLanguageModel({
      providerId: 'cloudflare-ai-gateway',
      modelId: 'google-ai-studio/gemini-3.5-flash',
      apiKey: 'k',
    });
    await (model as any)[method]({
      prompt: [
        { role: 'user', content: [{ type: 'text', text: 'orders today?' }] },
        {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: 'c1',
              toolName: 'lookup',
              input: { day: 'today' },
              providerOptions: { [key]: { thoughtSignature: 'sig-1' } },
            },
          ],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'c1',
              toolName: 'lookup',
              output: { type: 'json', value: { orders: 42 } },
            },
          ],
        },
      ],
      providerOptions: {},
    } as any);

    const toolCall = requests[0].messages.find((m: any) => m.tool_calls).tool_calls[0];
    expect(toolCall.extra_content?.google?.thought_signature).toBe('sig-1');
  });
});

import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { describe, expect, it } from 'vitest';
import { MastraError } from '../../error';
import { Agent } from '../agent';
import type { MessageListInput } from '../message-list';

// See https://github.com/mastra-ai/mastra/issues/32514
describe('agent rejects an OpenAI-style { messages } wrapper', () => {
  function createAgent() {
    let modelCalls = 0;
    const model = new MockLanguageModelV2({
      doGenerate: async () => {
        modelCalls++;
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'stop',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          content: [{ type: 'text', text: 'ok' }],
          warnings: [],
        };
      },
      doStream: async () => {
        modelCalls++;
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            { type: 'response-metadata', id: 'id-0', modelId: 'mock-model-id', timestamp: new Date(0) },
            { type: 'text-start', id: 'text-1' },
            { type: 'text-delta', id: 'text-1', delta: 'ok' },
            { type: 'text-end', id: 'text-1' },
            { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
          ]),
        };
      },
    });
    const agent = new Agent({ id: 'wrapper-agent', name: 'Wrapper Agent', instructions: 'test', model });
    return { agent, modelCalls: () => modelCalls };
  }

  const wrapper = { messages: [{ role: 'user', content: 'secret payload text' }] } as unknown as MessageListInput;

  const entryPoints: Array<[string, (agent: Agent) => Promise<unknown>]> = [
    ['generate', agent => agent.generate(wrapper)],
    ['stream', agent => agent.stream(wrapper)],
    ['streamUntilIdle', agent => agent.streamUntilIdle(wrapper)],
    ['network', agent => agent.network(wrapper)],
    ['generateLegacy', agent => agent.generateLegacy(wrapper)],
    ['streamLegacy', agent => agent.streamLegacy(wrapper)],
  ];

  it.each(entryPoints)(
    '%s() names the wrapper and the accepted shapes before calling the model',
    async (method, call) => {
      const { agent, modelCalls } = createAgent();

      const error = await call(agent).then(
        () => undefined,
        (err: unknown) => err,
      );

      expect(error).toBeInstanceOf(MastraError);
      expect(error).toMatchObject({ id: 'AGENT_MESSAGES_WRAPPER_INPUT', domain: 'AGENT', category: 'USER' });
      const message = (error as MastraError).message;
      expect(message).toContain(`${method}() received an object with a "messages" property`);
      expect(message).toContain(`agent.${method}([{ role: 'user', content: 'Hello' }])`);
      expect(message).not.toContain('secret payload text');
      expect(modelCalls()).toBe(0);
    },
  );

  it('still runs a direct message array and a string', async () => {
    const { agent, modelCalls } = createAgent();

    const fromArray = await agent.generate([{ role: 'user', content: 'hi' }]);
    const fromString = await agent.generate('hi');

    expect(fromArray.text).toBe('ok');
    expect(fromString.text).toBe('ok');
    expect(modelCalls()).toBe(2);
  });
});

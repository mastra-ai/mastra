import { createOpenAI as createOpenAIV4 } from '@ai-sdk/openai';
import { expect, it } from 'vitest';
import { MockMemory } from '../../../../memory/mock';
import { createSharedAgent, describeForAllEngines, useLoopScenarioAimock } from '../aimock-scenario';
import { SCENARIO_MODEL_ID } from '../types';

/**
 * An agent configured with an AI SDK v4 model (specification v1) can only run through
 * generateLegacy()/streamLegacy(). generate() and stream() must say so before the run
 * starts, on every engine: no request to the provider, nothing saved to the thread.
 */
describeForAllEngines('AIMock loop scenario: AI SDK v4 model', engine => {
  const getMock = useLoopScenarioAimock();

  it.each([
    ['generate', 'AGENT_GENERATE_V1_MODEL_NOT_SUPPORTED'],
    ['stream', 'AGENT_STREAM_V1_MODEL_NOT_SUPPORTED'],
  ] as const)('%s() rejects the model before the run starts', async (method, errorId) => {
    const llm = getMock();
    llm.on({ endpoint: 'chat' }, { content: 'This model should never be called.' });
    const memory = new MockMemory();
    const { agent } = await createSharedAgent(llm, {
      engine,
      memory,
      model: () => createOpenAIV4({ apiKey: 'test-key', baseURL: `${llm.url}/v1` }).chat(SCENARIO_MODEL_ID),
    });
    const threadId = `v4-model-${engine}-${method}`;

    await expect(agent[method]('Hello', { memory: { thread: threadId, resource: 'user-1' } })).rejects.toMatchObject({
      id: errorId,
      message: expect.stringContaining(`${method}Legacy()`),
    });

    expect(llm.getRequests()).toHaveLength(0);
    const { messages } = await memory.recall({ threadId, resourceId: 'user-1' });
    expect(messages).toEqual([]);
  });
});

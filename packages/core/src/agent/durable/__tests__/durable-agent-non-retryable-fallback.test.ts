import { APICallError } from '@ai-sdk/provider-v5';
import { describe, expect, it } from 'vitest';
import { Mastra } from '../../../mastra';
import { Agent } from '../../agent';
import { createDurableAgent } from '../create-durable-agent';

function failingModel(id: string, calls: string[], isRetryable: boolean) {
  const fail = async () => {
    calls.push(id);
    throw new APICallError({
      message: 'invalid x-api-key',
      url: 'https://example.test',
      requestBodyValues: {},
      statusCode: isRetryable ? 503 : 401,
      isRetryable,
    });
  };
  return {
    specificationVersion: 'v2',
    provider: 'test',
    modelId: id,
    supportedUrls: {},
    doGenerate: fail,
    doStream: fail,
  };
}

async function run(isRetryable: boolean) {
  const calls: string[] = [];
  const base = new Agent({
    id: 'fallback-agent',
    name: 'fallback-agent',
    instructions: 'be helpful',
    model: [
      { model: failingModel('primary', calls, isRetryable) as any, maxRetries: 2 },
      { model: failingModel('backup', calls, isRetryable) as any, maxRetries: 2 },
    ],
  });
  const agent = createDurableAgent({ agent: base });
  new Mastra({ agents: { agent }, logger: false });
  await agent.generate('hi').catch(() => {});
  return calls;
}

// #33459
describe('DurableAgent model fallback with non-retryable errors', () => {
  it('moves to the next model without retrying a non-retryable error', async () => {
    expect(await run(false)).toEqual(['primary', 'backup']);
  });

  it('still retries a retryable error', async () => {
    const calls = await run(true);
    expect(calls.filter(id => id === 'primary').length).toBeGreaterThan(1);
  });
});

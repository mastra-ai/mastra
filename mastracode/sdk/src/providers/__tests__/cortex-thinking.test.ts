import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ThinkingLevelSetting } from '../../thinking.js';
import { ModelRouterLanguageModelWithThinking, providerThinkingOptions } from '../provider-thinking.js';

async function requestBody(modelId: `${string}/${string}`, level: ThinkingLevelSetting) {
  vi.stubEnv('SNOWFLAKE_ACCOUNT', 'test-account');
  const fetchMock = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response('{}', { status: 400 }));
  vi.stubGlobal('fetch', fetchMock);
  const model = new ModelRouterLanguageModelWithThinking(
    { id: modelId, apiKey: 'test-key' },
    providerThinkingOptions(modelId, level),
  );
  await model.doStream({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }).catch(() => {});
  const call = fetchMock.mock.calls.find(([url]) => String(url).includes('snowflakecomputing.com'));
  return JSON.parse(String(call?.[1]?.body));
}

describe('Snowflake Cortex thinking requests (#30928)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('sends reasoning_effort to GPT models', async () => {
    const body = await requestBody('snowflake-cortex/openai-gpt-5', 'xhigh');
    expect(body.reasoning_effort).toBe('high');
    expect(body).not.toHaveProperty('reasoning');
  });

  it('sends a reasoning object to Claude models', async () => {
    const body = await requestBody('snowflake-cortex/claude-sonnet-4-5', 'medium');
    expect(body.reasoning).toEqual({ effort: 'medium' });
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  it('sends nothing when thinking is off', async () => {
    const body = await requestBody('snowflake-cortex/claude-sonnet-4-5', 'off');
    expect(body.model).toBe('claude-sonnet-4-5');
    expect(body).not.toHaveProperty('reasoning');
  });
});

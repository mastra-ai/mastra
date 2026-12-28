import { RequestContext } from '@mastra/core/request-context';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { advanceHostModelRoute, getSuggestNextPrompt, setHostModelRoute } from '../model.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("a run's prompt suggestion setting", () => {
  it.each([
    ['is off when the host says nothing', undefined],
    ['is off when the host turns it off', false],
    ['is off when the host declines this run', () => false],
  ])('%s', (_name, promptSuggestions) => {
    expect(getSuggestNextPrompt(promptSuggestions, new RequestContext())).toBe(false);
  });

  it.each([
    ['suggests on every run when the host turns it on', true],
    ['suggests when the host accepts this run', () => true],
  ])('%s', (_name, promptSuggestions) => {
    expect(getSuggestNextPrompt(promptSuggestions, new RequestContext())).toEqual({ model: expect.any(Function) });
  });
});

describe('the model that writes the suggestion', () => {
  async function suggestionModelId(requestContext: RequestContext) {
    const config = getSuggestNextPrompt(true, requestContext);
    if (!config || typeof config.model !== 'function') throw new Error('Expected a model function');
    const model = await config.model({ requestContext });
    return typeof model === 'object' && 'modelId' in model ? model.modelId : model;
  }

  function requestOnRoute(...modelIds: string[]) {
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-key');
    vi.stubEnv('OPENAI_API_KEY', 'test-key');
    const requestContext = new RequestContext();
    setHostModelRoute(
      requestContext,
      modelIds.map(modelId => ({ modelId })),
    );
    return requestContext;
  }

  it("is the low-cost one of the session model's provider", async () => {
    const requestContext = requestOnRoute('anthropic/claude-opus-5-5', 'openai/gpt-6.2-sol');

    expect(await suggestionModelId(requestContext)).toBe('claude-haiku-5-5');
  });

  it('follows the reply to the provider that served it after a fallback', async () => {
    const requestContext = requestOnRoute('anthropic/claude-opus-5-5', 'openai/gpt-6.2-sol');
    advanceHostModelRoute(requestContext);

    expect(await suggestionModelId(requestContext)).toBe('gpt-6-luna');
  });
});

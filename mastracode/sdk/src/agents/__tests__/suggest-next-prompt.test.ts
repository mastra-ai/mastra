import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RequestContext } from '@mastra/core/request-context';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadSettings, saveSettings } from '../../onboarding/settings.js';
import { advanceHostModelRoute, getSuggestNextPrompt, setHostModelRoute } from '../model.js';

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
  vi.unstubAllEnvs();
});

function settingsFile(): string {
  dir = mkdtempSync(join(tmpdir(), 'mc-suggest-next-prompt-'));
  return join(dir, 'settings.json');
}

function setPromptSuggestions(filePath: string, enabled: boolean): void {
  const settings = loadSettings(filePath);
  settings.preferences.promptSuggestions = enabled;
  saveSettings(settings, filePath);
}

describe("a run's prompt suggestion setting", () => {
  it('asks for a suggestion with the low-cost model and follows a change in /settings on the next run', () => {
    const settingsPath = settingsFile();
    setPromptSuggestions(settingsPath, true);
    expect(getSuggestNextPrompt({ promptSuggestions: true, settingsPath })).toEqual({ model: expect.any(Function) });

    setPromptSuggestions(settingsPath, false);
    expect(getSuggestNextPrompt({ promptSuggestions: true, settingsPath })).toBe(false);

    setPromptSuggestions(settingsPath, true);
    expect(getSuggestNextPrompt({ promptSuggestions: true, settingsPath })).toEqual({ model: expect.any(Function) });
  });

  it('asks for no suggestion when the host does not show them, even with /settings on', () => {
    const settingsPath = settingsFile();
    setPromptSuggestions(settingsPath, true);

    expect(getSuggestNextPrompt({ settingsPath })).toBe(false);
    expect(getSuggestNextPrompt({ promptSuggestions: false, settingsPath })).toBe(false);
  });
});

describe('the model that writes the suggestion', () => {
  async function suggestionModelId(requestContext: RequestContext) {
    const settingsPath = settingsFile();
    setPromptSuggestions(settingsPath, true);
    const config = getSuggestNextPrompt({ promptSuggestions: true, settingsPath });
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

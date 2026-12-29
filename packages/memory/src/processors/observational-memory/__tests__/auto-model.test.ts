import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveAutoModelId } from '../auto-model';

describe('resolveAutoModelId', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('picks the low-cost model for the main provider', () => {
    vi.stubEnv('GOOGLE_GENERATIVE_AI_API_KEY', '');
    expect(resolveAutoModelId('anthropic/claude-opus-4-6')).toBe('anthropic/claude-haiku-5-5');
    expect(resolveAutoModelId('openai-codex/gpt-5.5')).toBe('openai/gpt-6-luna');
    expect(resolveAutoModelId('google/gemini-3.1-pro-preview')).toBe('google/gemini-3.5-flash-lite');
  });

  it('keeps the mastra gateway prefix', () => {
    vi.stubEnv('GOOGLE_GENERATIVE_AI_API_KEY', '');
    expect(resolveAutoModelId('mastra/openai/gpt-5.5')).toBe('mastra/openai/gpt-6-luna');
  });

  it('returns the main model for providers without a low-cost pick', () => {
    vi.stubEnv('GOOGLE_GENERATIVE_AI_API_KEY', '');
    expect(resolveAutoModelId('custom-provider/custom-model')).toBe('custom-provider/custom-model');
    expect(resolveAutoModelId(undefined)).toBeUndefined();
  });

  it.each(['constructor', 'toString', '__proto__', 'mastra/constructor'])(
    'keeps the main model for an unmapped provider named %s',
    provider => {
      const id = `${provider}/model`;
      expect(resolveAutoModelId(id, { canUseProvider: () => false })).toBe(id);
    },
  );

  it('honors an explicit mapping for constructor', () => {
    const autoModels = { constructor: 'constructor/cheap' };
    expect(resolveAutoModelId('constructor/model', { autoModels, canUseProvider: () => false })).toBe(
      'constructor/cheap',
    );
  });

  it('prefers Gemini when the Google key is set', () => {
    vi.stubEnv('GOOGLE_GENERATIVE_AI_API_KEY', 'test-key');
    expect(resolveAutoModelId('openai/gpt-5.5')).toBe('google/gemini-3.5-flash-lite');
    expect(resolveAutoModelId(undefined)).toBe('google/gemini-3.5-flash-lite');
  });

  it('applies overrides', () => {
    vi.stubEnv('GOOGLE_GENERATIVE_AI_API_KEY', '');
    const autoModels = { google: 'google/gemini-3.5-flash' };
    expect(resolveAutoModelId('google/gemini-3.1-pro-preview', { autoModels })).toBe('google/gemini-3.5-flash');
    expect(resolveAutoModelId('mastra/google/gemini-3.1-pro-preview', { autoModels })).toBe(
      'mastra/google/gemini-3.5-flash',
    );
  });

  it('skips Gemini when the caller cannot use Google, even with the server key set', () => {
    vi.stubEnv('GOOGLE_GENERATIVE_AI_API_KEY', 'test-key');
    const canUseProvider = (providerId: string) => providerId !== 'google';
    expect(resolveAutoModelId('anthropic/claude-opus-4-6', { canUseProvider })).toBe('anthropic/claude-haiku-5-5');
  });

  it('prefers Gemini when the caller can use Google, even without the server key', () => {
    vi.stubEnv('GOOGLE_GENERATIVE_AI_API_KEY', '');
    expect(resolveAutoModelId('anthropic/claude-opus-4-6', { canUseProvider: () => true })).toBe(
      'google/gemini-3.5-flash-lite',
    );
  });
});

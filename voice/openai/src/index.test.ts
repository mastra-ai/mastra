import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OpenAIVoice } from './index.js';

describe('OpenAIVoice', () => {
  let voice: OpenAIVoice;

  beforeEach(() => {
    vi.stubEnv('OPENAI_API_KEY', 'test-key');
    voice = new OpenAIVoice();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('getSpeakers', () => {
    it('should list available voices', async () => {
      const speakers = await voice.getSpeakers();
      expect(speakers).toContainEqual({ voiceId: 'alloy' });
      expect(speakers).toContainEqual({ voiceId: 'nova' });
    });
  });

  it('should initialize with default parameters', async () => {
    const defaultVoice = new OpenAIVoice();
    const speakers = await defaultVoice.getSpeakers();
    expect(speakers).toBeInstanceOf(Array);
    expect(speakers.length).toBeGreaterThan(0);
  });

  describe('error handling', () => {
    it('should handle empty text', async () => {
      await expect(
        voice.speak('', {
          speaker: 'alloy',
        }),
      ).rejects.toThrow();
    });
  });
});

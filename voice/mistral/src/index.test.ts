import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MistralVoice } from './index.js';

describe('MistralVoice', () => {
  let voice: MistralVoice;

  beforeEach(() => {
    vi.stubEnv('MISTRAL_API_KEY', 'test-key');
    voice = new MistralVoice();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('should initialize with default parameters', () => {
    const defaultVoice = new MistralVoice();
    expect(defaultVoice).toBeInstanceOf(MistralVoice);
  });

  describe('speak', () => {
    it('should throw on empty text', async () => {
      await expect(voice.speak('')).rejects.toThrow('Input text is empty');
    });
  });

  describe('getListener', () => {
    it('should report listening as enabled', async () => {
      const result = await voice.getListener();
      expect(result).toEqual({ enabled: true });
    });
  });

  describe('error handling', () => {
    it('should throw when no API key is available', () => {
      const originalKey = process.env.MISTRAL_API_KEY;
      delete process.env.MISTRAL_API_KEY;

      try {
        expect(() => new MistralVoice()).toThrow();
      } finally {
        if (originalKey) {
          process.env.MISTRAL_API_KEY = originalKey;
        }
      }
    });
  });
});

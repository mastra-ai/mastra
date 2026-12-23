import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AzureVoice } from './index';

describe('AzureVoice', () => {
  const voice = new AzureVoice({
    speechModel: { apiKey: 'test-key', region: 'eastus' },
    listeningModel: { apiKey: 'test-key', region: 'eastus' },
  });

  beforeEach(() => {
    vi.stubEnv('AZURE_API_KEY', 'test-key');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('getSpeakers', () => {
    it('should list available voices', async () => {
      const voices = await voice.getSpeakers();
      expect(voices.length).toBeGreaterThan(0);
      expect(voices[0]).toHaveProperty('voiceId');
      expect(voices[0]).toHaveProperty('language');
      expect(voices[0]).toHaveProperty('region');
    });
  });

  it('should initialize with default parameters', async () => {
    const defaultVoice = new AzureVoice();
    const voices = await defaultVoice.getSpeakers();
    expect(voices).toBeInstanceOf(Array);
    expect(voices.length).toBeGreaterThan(0);
  });

  describe('error handling', () => {
    it('should handle empty text', async () => {
      await expect(voice.speak('')).rejects.toThrow('Input text is empty');
    });

    it('should handle missing API key', () => {
      const { AZURE_API_KEY } = process.env;
      delete process.env.AZURE_API_KEY;

      expect(() => {
        new AzureVoice({
          speechModel: { region: 'eastus' },
        });
      }).toThrow('No Azure API key provided for speech model');

      process.env.AZURE_API_KEY = AZURE_API_KEY;
    });
  });
});

import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OpenAIVoice } from './index.js';

describe('OpenAIVoice credentials', () => {
  beforeEach(() => {
    vi.stubEnv('OPENAI_API_KEY', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('configures only speech with a speech model key (#32979)', () => {
    const voice = new OpenAIVoice({ speechModel: { name: 'tts-1', apiKey: 'test-speech-key' } });

    expect(voice.speechClient?.apiKey).toBe('test-speech-key');
    expect(voice.listeningClient).toBeUndefined();
  });

  it('configures only listening with a listening model key', () => {
    const voice = new OpenAIVoice({ listeningModel: { name: 'whisper-1', apiKey: 'test-listening-key' } });

    expect(voice.listeningClient?.apiKey).toBe('test-listening-key');
    expect(voice.speechClient).toBeUndefined();
  });

  it('advertises speakers but not transcription when only speech is configured', async () => {
    const voice = new OpenAIVoice({ speechModel: { apiKey: 'test-speech-key' } });

    await expect(voice.getSpeakers()).resolves.toContainEqual({ voiceId: 'alloy' });
    await expect(voice.getListener()).resolves.toEqual({ enabled: false });
  });

  it('advertises transcription but no speakers when only listening is configured', async () => {
    const voice = new OpenAIVoice({ listeningModel: { apiKey: 'test-listening-key' } });

    await expect(voice.getListener()).resolves.toEqual({ enabled: true });
    await expect(voice.getSpeakers()).resolves.toEqual([]);
  });

  it('rejects construction when neither direction has a key', () => {
    expect(() => new OpenAIVoice()).toThrow(/At least one of OPENAI_API_KEY/);
  });

  it('uses OPENAI_API_KEY for both directions by default', () => {
    vi.stubEnv('OPENAI_API_KEY', 'test-default-key');

    const voice = new OpenAIVoice();

    expect(voice.speechClient?.apiKey).toBe('test-default-key');
    expect(voice.listeningClient?.apiKey).toBe('test-default-key');
  });

  it('uses the explicit speech key and the environment listening key', () => {
    vi.stubEnv('OPENAI_API_KEY', 'test-default-key');

    const voice = new OpenAIVoice({ speechModel: { apiKey: 'test-speech-key' } });

    expect(voice.speechClient?.apiKey).toBe('test-speech-key');
    expect(voice.listeningClient?.apiKey).toBe('test-default-key');
  });

  it('rejects listen at call time when only speech is configured', async () => {
    const voice = new OpenAIVoice({ speechModel: { apiKey: 'test-speech-key' } });

    await expect(voice.listen(new PassThrough())).rejects.toThrow('Listening model not configured');
  });

  it('rejects speak at call time when only listening is configured', async () => {
    const voice = new OpenAIVoice({ listeningModel: { apiKey: 'test-listening-key' } });

    await expect(voice.speak('hi')).rejects.toThrow('Speech model not configured');
  });
});

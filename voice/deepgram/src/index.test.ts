import { describe, expect, it } from 'vitest';

import { DeepgramVoice } from './index.js';

describe('DeepgramVoice', () => {
  const voice = new DeepgramVoice({
    speechModel: { name: 'aura', apiKey: 'test-key' },
    listeningModel: { name: 'whisper', apiKey: 'test-key' },
  });

  describe('getSpeakers', () => {
    it('should list available voices', async () => {
      const speakers = await voice.getSpeakers();
      const expectedVoiceIds = ['asteria-en', 'stella-en', 'luna-en'];
      expectedVoiceIds.forEach(voiceId => {
        expect(speakers.some(s => s.voiceId === voiceId)).toBe(true);
      });
    });
  });

  describe('error handling', () => {
    it('should handle empty text', async () => {
      await expect(voice.speak('', { speaker: 'asteria-en' })).rejects.toThrow('Input text is empty');
    });

    it('should handle whitespace-only text', async () => {
      await expect(voice.speak('   \n\t  ', { speaker: 'asteria-en' })).rejects.toThrow('Input text is empty');
    });
  });
});

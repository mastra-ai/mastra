import { describe, expect, it } from 'vitest';

import { GladiaVoice } from './index';

describe('GladiaVoice', () => {
  const voice = new GladiaVoice({ listeningModel: { apiKey: 'test-key' } });

  it('should handle errors gracefully for speak', async () => {
    await expect(voice.speak('Hello', { speaker: 'invalid-voice-id' })).rejects.toThrow(
      'Gladia does not support text-to-speech.',
    );
  });
});

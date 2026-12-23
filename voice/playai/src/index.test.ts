import { describe, expect, it } from 'vitest';

import { PlayAIVoice, PLAYAI_VOICES } from './index.js';

describe('PlayAIVoice', () => {
  const voice = new PlayAIVoice({
    speechModel: { name: 'PlayDialog', apiKey: 'test-key', userId: 'test-user' },
  });

  it('should verify available speakers', async () => {
    const speakers = await voice.getSpeakers();
    expect(speakers.length).toBeGreaterThan(0);
    expect(speakers[0]).toHaveProperty('voiceId');
    expect(speakers[0].voiceId).toBe(PLAYAI_VOICES[0].id);
  });
});

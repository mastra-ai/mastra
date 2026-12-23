import { describe, expect, it } from 'vitest';

import { SARVAM_VOICES } from './voices';
import { SarvamVoice } from './index';

describe('SarvamVoice', () => {
  const voice = new SarvamVoice({
    speechModel: { model: 'bulbul:v3', apiKey: 'test-key', language: 'en-IN' },
  });

  it('should verify available speakers', async () => {
    const speakers = await voice.getSpeakers();
    expect(speakers.length).toBeGreaterThan(0);
    expect(speakers[0]).toHaveProperty('voiceId');
    expect(speakers[0].voiceId).toBe(SARVAM_VOICES[0]);
  });
});

import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';

import { MurfVoice } from './index';

describe('MurfVoice', () => {
  const voice = new MurfVoice({ speechModel: { name: 'GEN2', apiKey: 'test-key' } });

  it('should list available speakers', async () => {
    const speakers = await voice.getSpeakers();
    expect(speakers.length).toBeGreaterThan(0);
    expect(speakers[0]).toHaveProperty('voiceId');
  });

  it('should throw error for speech recognition', async () => {
    const audioStream = Readable.from(Buffer.from('dummy audio data'));
    await expect(voice.listen(audioStream)).rejects.toThrow('Murf does not support speech recognition');
  });
});

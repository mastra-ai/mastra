import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { DeepgramVoice } from './index.js';

let queries: Record<string, string>[] = [];

// A tiny fake audio payload; the tests only need the stream path to complete.
const AUDIO = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00]);

const server = setupServer(
  http.post('https://api.deepgram.com/v1/speak', ({ request }) => {
    queries.push(Object.fromEntries(new URL(request.url).searchParams));
    return new HttpResponse(AUDIO, { headers: { 'content-type': 'audio/mpeg' } });
  }),
);

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => {
  queries = [];
  server.resetHandlers();
});
afterAll(() => server.close());

async function drain(stream: NodeJS.ReadableStream): Promise<number> {
  let total = 0;
  for await (const chunk of stream) {
    total += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
  }
  return total;
}

describe('DeepgramVoice.speak', () => {
  // Technical: the constructor's speechModel.properties were dropped by the private
  // stored-model copy, so only the model reached Deepgram. (#31868)
  it('sends the speech model properties set on the constructor (#31868)', async () => {
    const voice = new DeepgramVoice({
      speechModel: {
        name: 'aura',
        apiKey: 'dg-key',
        properties: { encoding: 'mp3', sample_rate: 24000, bit_rate: 64000 },
      },
    });

    const audio = await voice.speak('hello');
    const bytes = await drain(audio);

    expect(bytes).toBeGreaterThan(0);
    expect(queries).toEqual([
      { model: 'aura-asteria-en', encoding: 'mp3', sample_rate: '24000', bit_rate: '64000' },
    ]);
  });

  // Technical: per-call options must still win, and `speaker` must not become a query
  // parameter. (#31868)
  it('lets per-call options override constructor properties while keeping the rest (#31868)', async () => {
    const voice = new DeepgramVoice({
      speechModel: {
        name: 'aura',
        apiKey: 'dg-key',
        properties: { encoding: 'mp3', sample_rate: 24000, bit_rate: 64000 },
      },
    });

    const audio = await voice.speak('hello', {
      speaker: 'asteria-en',
      encoding: 'linear16',
      sample_rate: 16000,
    });
    await drain(audio);

    expect(queries).toEqual([
      { model: 'aura-asteria-en', encoding: 'linear16', sample_rate: '16000', bit_rate: '64000' },
    ]);
  });
});

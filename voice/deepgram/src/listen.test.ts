import { Readable } from 'node:stream';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { DeepgramVoice } from './index.js';

let queries: Record<string, string>[] = [];

const server = setupServer(
  http.post('https://api.deepgram.com/v1/listen', ({ request }) => {
    queries.push(Object.fromEntries(new URL(request.url).searchParams));
    return HttpResponse.json({
      metadata: {},
      results: { channels: [{ alternatives: [{ transcript: 'hello there', words: [] }] }] },
    });
  }),
);

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => {
  queries = [];
  server.resetHandlers();
});
afterAll(() => server.close());

describe('DeepgramVoice.listen', () => {
  it.each([
    { name: 'no options', options: undefined, params: { model: 'nova-3' } },
    {
      name: 'an unset option beside a set one',
      options: { diarize: true, language: undefined },
      params: { model: 'nova-3', diarize: 'true' },
    },
  ])('asks Deepgram only for the options that are set ($name)', async ({ options, params }) => {
    const voice = new DeepgramVoice({ listeningModel: { name: 'nova-3', apiKey: 'dg-key' } });

    const result = await voice.listen(Readable.from(Buffer.from('audio')), options);

    expect(result.transcript).toBe('hello there');
    expect(queries).toEqual([params]);
  });

  // Technical: the constructor's listeningModel.language/properties were dropped by the
  // private stored-model copy, so only the model reached Deepgram. (#31868)
  it('asks Deepgram for the listening model language and properties set on the constructor (#31868)', async () => {
    const voice = new DeepgramVoice({
      listeningModel: {
        name: 'nova-3',
        apiKey: 'dg-key',
        language: 'fr',
        properties: { smart_format: true, punctuate: true },
      },
    });

    await voice.listen(Readable.from(Buffer.from('audio')));

    expect(queries).toEqual([{ model: 'nova-3', language: 'fr', smart_format: 'true', punctuate: 'true' }]);
  });

  // Technical: per-call options must still win, and an internally consumed option
  // (diarize_speaker_count) must stay off the query. (#31868)
  it('lets per-call options override constructor defaults while keeping the rest (#31868)', async () => {
    const voice = new DeepgramVoice({
      listeningModel: {
        name: 'nova-3',
        apiKey: 'dg-key',
        language: 'fr',
        properties: { smart_format: true, punctuate: true },
      },
    });

    await voice.listen(Readable.from(Buffer.from('audio')), {
      language: 'en',
      smart_format: false,
      diarize: true,
      diarize_speaker_count: 2,
    });

    expect(queries).toEqual([
      { model: 'nova-3', language: 'en', smart_format: 'false', punctuate: 'true', diarize: 'true' },
    ]);
  });
});

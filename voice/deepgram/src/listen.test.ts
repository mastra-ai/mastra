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

  // Technical: `language` and `diarize` can also arrive through the constructor's
  // listening `properties`; the dedicated `language`/`diarize` entries must not
  // erase them when those are unset. (#31868)
  it('asks Deepgram for the language set through listening properties (#31868)', async () => {
    const voice = new DeepgramVoice({
      listeningModel: { name: 'nova-3', apiKey: 'dg-key', properties: { language: 'fr' } },
    });

    await voice.listen(Readable.from(Buffer.from('audio')));

    expect(queries).toEqual([{ model: 'nova-3', language: 'fr' }]);
  });

  it('asks Deepgram for diarize set through listening properties (#31868)', async () => {
    const voice = new DeepgramVoice({
      listeningModel: { name: 'nova-3', apiKey: 'dg-key', properties: { diarize: true } },
    });

    await voice.listen(Readable.from(Buffer.from('audio')));

    expect(queries).toEqual([{ model: 'nova-3', diarize: 'true' }]);
  });

  // Technical: a defined top-level listeningModel.language still takes precedence
  // over the same key in `properties`. (#31868)
  it('lets a top-level listening language override the same property (#31868)', async () => {
    const voice = new DeepgramVoice({
      listeningModel: { name: 'nova-3', apiKey: 'dg-key', language: 'de', properties: { language: 'fr' } },
    });

    await voice.listen(Readable.from(Buffer.from('audio')));

    expect(queries).toEqual([{ model: 'nova-3', language: 'de' }]);
  });

  // Technical: per-call options still win over listening properties, including an
  // explicit diarize: false over properties.diarize: true. (#31868)
  it('lets per-call options override listening properties (#31868)', async () => {
    const voice = new DeepgramVoice({
      listeningModel: {
        name: 'nova-3',
        apiKey: 'dg-key',
        properties: { language: 'fr', diarize: true },
      },
    });

    await voice.listen(Readable.from(Buffer.from('audio')), { language: 'en', diarize: false });

    expect(queries).toEqual([{ model: 'nova-3', language: 'en', diarize: 'false' }]);
  });

  // Technical: a per-call key that is present but `undefined` means "not set", so
  // it must not erase the same constructor property. (#31868)
  it('keeps a constructor property when the same per-call option is undefined (#31868)', async () => {
    const voice = new DeepgramVoice({
      listeningModel: { name: 'nova-3', apiKey: 'dg-key', properties: { smart_format: true } },
    });

    await voice.listen(Readable.from(Buffer.from('audio')), { smart_format: undefined });

    expect(queries).toEqual([{ model: 'nova-3', smart_format: 'true' }]);
  });
});

import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { OpenAIVoice } from './index.js';
import type { OpenAIConfig } from './index.js';

describe('OpenAIVoice listen requests', () => {
  let server: Server;
  let baseURL: string;
  let form: FormData;

  beforeEach(async () => {
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      form = await new Response(Buffer.concat(chunks), {
        headers: { 'content-type': req.headers['content-type']! },
      }).formData();
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ text: 'hello' }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  });

  afterEach(async () => {
    await new Promise(resolve => server.close(resolve));
  });

  async function listen(name?: OpenAIConfig['name'], options?: Record<string, unknown>) {
    const voice = new OpenAIVoice({ listeningModel: { name, apiKey: 'test-key', options: { baseURL } } });
    const audio = new PassThrough();
    audio.end('audio');
    return voice.listen(audio, options);
  }

  it('transcribes with gpt-transcribe by default (#33897)', async () => {
    await expect(listen()).resolves.toBe('hello');

    expect(form.get('model')).toBe('gpt-transcribe');
  });

  it('sends the language the way gpt-transcribe accepts it', async () => {
    await listen(undefined, { language: 'en' });

    expect(form.getAll('languages[]')).toEqual(['en']);
    expect(form.has('language')).toBe(false);
  });

  it('keeps whisper-1 and its options when it is selected', async () => {
    await listen('whisper-1', { language: 'en', response_format: 'verbose_json' });

    expect(form.get('model')).toBe('whisper-1');
    expect(form.get('language')).toBe('en');
    expect(form.has('languages[]')).toBe(false);
    expect(form.get('response_format')).toBe('verbose_json');
  });
});

import type { LanguageModelV4CallOptions, LanguageModelV4FilePart } from '@ai-sdk/provider-v7';
import { describe, expect, it } from 'vitest';
import { nativeGatewayRequest, prepareNativeGatewayCall } from './mastra-native-adapter.js';

const image: LanguageModelV4FilePart = {
  type: 'file',
  mediaType: 'image/png',
  data: { type: 'data', data: 'aGVsbG8=' },
};
const imageUrl = 'data:image/png;base64,aGVsbG8=';

describe('Gateway native protocol compatibility', () => {
  it('keeps native image options and repeated files in separate tool results', () => {
    const options: LanguageModelV4CallOptions = {
      prompt: [
        { role: 'user', content: [image] },
        {
          role: 'tool',
          content: ['first', 'second'].map(toolCallId => ({
            type: 'tool-result',
            toolCallId,
            toolName: 'lookup',
            output: { type: 'content', value: [image, image] },
          })),
        },
      ],
    };
    const result = nativeGatewayRequest(
      { sdk: 'openai', api: 'chat' },
      {
        messages: [
          { role: 'user', content: [{ type: 'image_url', image_url: { url: imageUrl, detail: 'low' } }] },
          { role: 'tool', tool_call_id: 'first', content: '' },
          { role: 'tool', tool_call_id: 'second', content: '' },
        ],
      },
      options,
      'openai/gpt-6.1-sol',
    );
    expect(result.messages).toEqual([
      { role: 'user', content: [{ type: 'image_url', image_url: { url: imageUrl, detail: 'low' } }] },
      ...['first', 'second'].map(tool_call_id => ({
        role: 'tool',
        tool_call_id,
        content: Array.from({ length: 2 }, () => ({ type: 'image_url', image_url: { url: imageUrl } })),
      })),
    ]);
  });

  it('restores video between text and a native Responses image without dropping image options', () => {
    const selection = { sdk: 'openai', api: 'responses' } as const;
    const options: LanguageModelV4CallOptions = {
      prompt: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Compare these.' },
            {
              type: 'file',
              mediaType: 'video/mp4',
              data: { type: 'url', url: new URL('https://example.test/video.mp4') },
            },
            image,
          ],
        },
      ],
    };
    expect(prepareNativeGatewayCall(selection, options).prompt).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Compare these.' }, image] },
    ]);
    const result = nativeGatewayRequest(
      selection,
      {
        input: [
          {
            role: 'user',
            content: [
              { type: 'input_text', text: 'Compare these.' },
              { type: 'input_image', image_url: imageUrl, detail: 'low' },
            ],
          },
        ],
      },
      options,
      'openai/gpt-6.1-sol',
    );
    expect(result.input).toEqual([
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'Compare these.' },
          { type: 'input_video', video_url: 'https://example.test/video.mp4' },
          { type: 'input_image', image_url: imageUrl, detail: 'low' },
        ],
      },
    ]);
  });

  it('rejects a file reference that belongs to another provider', () => {
    const options: LanguageModelV4CallOptions = {
      prompt: [
        {
          role: 'user',
          content: [
            {
              type: 'file',
              mediaType: 'application/pdf',
              data: { type: 'reference', reference: { anthropic: 'foreign-file' } },
            },
          ],
        },
      ],
    };
    expect(() =>
      nativeGatewayRequest(
        { sdk: 'openai', api: 'responses' },
        {
          input: [{ role: 'user', content: [] }],
        },
        options,
        'openai/gpt-6.1-sol',
      ),
    ).toThrow('No gateway file reference for openai');
  });

  it.each(['chat', 'generateContent'] as const)('forwards portable sampling controls on %s', api => {
    const result = nativeGatewayRequest(
      { sdk: api === 'chat' ? 'openai' : 'google', api },
      api === 'chat' ? { messages: [] } : { generationConfig: { candidateCount: 1 } },
      { prompt: [], maxOutputTokens: 64, topK: 20, temperature: 0.6 },
      'openai/gpt-6.1-sol',
    );
    expect(result).toMatchObject(
      api === 'chat'
        ? { max_tokens: 64, top_k: 20, temperature: 0.6 }
        : { generationConfig: { candidateCount: 1, maxOutputTokens: 64, topK: 20, temperature: 0.6 } },
    );
  });
});

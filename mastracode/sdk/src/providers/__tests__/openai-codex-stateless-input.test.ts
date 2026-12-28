import { createOpenAI } from '@ai-sdk/openai';
import type { LanguageModelV4Prompt } from '@ai-sdk/provider';
import { wrapLanguageModel } from 'ai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildOpenAICodexOAuthFetch, createCodexMiddleware, stripCodexInputItemIds } from '../openai-codex.js';

const storage = {
  reload: vi.fn(),
  get: vi.fn(() => ({ type: 'oauth', access: 'oauth-token', expires: Date.now() + 60_000, accountId: 'acct-1' })),
  getApiKey: vi.fn(),
};

// A thread's second turn: the stored assistant message carries the ids the
// Responses API returned on the first turn.
const prompt: LanguageModelV4Prompt = [
  { role: 'user', content: [{ type: 'text', text: 'Fix the bug' }] },
  {
    role: 'assistant',
    content: [
      {
        type: 'reasoning',
        text: 'Looking at the code',
        providerOptions: { openai: { itemId: 'rs_expired', reasoningEncryptedContent: 'enc-blob' } },
      },
      { type: 'text', text: 'Done.', providerOptions: { openai: { itemId: 'msg_expired' } } },
    ],
  },
  { role: 'user', content: [{ type: 'text', text: 'Thanks, now run the tests' }] },
];

describe('Codex stateless input', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends replayed reasoning and message items without server ids', async () => {
    let sentBody: any;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) => {
        sentBody = JSON.parse(await request.text());
        return new Response(JSON.stringify({ error: { message: 'stop here' } }), { status: 400 });
      }),
    );

    const openai = createOpenAI({
      apiKey: 'oauth-dummy-key',
      fetch: buildOpenAICodexOAuthFetch({ authStorage: storage as any }),
    });
    const model = wrapLanguageModel({
      model: openai.responses('gpt-5.5'),
      middleware: createCodexMiddleware('medium'),
    });

    await expect(model.doGenerate({ prompt })).rejects.toThrow();

    expect(sentBody.store).toBe(false);
    const reasoning = sentBody.input.find((item: any) => item.type === 'reasoning');
    expect(reasoning).toEqual({
      type: 'reasoning',
      encrypted_content: 'enc-blob',
      summary: [{ type: 'summary_text', text: 'Looking at the code' }],
    });
    const assistant = sentBody.input.find((item: any) => item.role === 'assistant');
    expect(assistant).not.toHaveProperty('id');
    expect(JSON.stringify(sentBody.input)).not.toMatch(/rs_expired|msg_expired/);
  });
});

/** Answers like the Codex API: refuses an output cap or a request that doesn't stream, and streams its reply. */
async function codexApi(request: Request): Promise<Response> {
  const body = JSON.parse(await request.text());
  if ('max_output_tokens' in body) return Response.json({ detail: 'Unsupported parameter' }, { status: 400 });
  if (body.stream !== true) return Response.json({ detail: 'Stream must be set to true' }, { status: 400 });
  const response = { id: 'resp_1', created_at: 0, model: body.model, output: [] };
  const item = { type: 'message', role: 'assistant', id: 'msg_1', status: 'completed' };
  const content = (text: string) => [{ type: 'output_text', text, annotations: [] }];
  const events = [
    { type: 'response.created', response },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
    { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'Run the ' },
    { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'tests' },
    { type: 'response.output_item.done', output_index: 0, item: { ...item, content: content('Run the tests') } },
    { type: 'response.completed', response: { ...response, usage: { input_tokens: 5, output_tokens: 3 } } },
  ];
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

describe('Codex plain requests', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('get the whole reply of an API that only streams and takes no output cap', async () => {
    vi.stubGlobal('fetch', vi.fn(codexApi));
    const openai = createOpenAI({
      apiKey: 'oauth-dummy-key',
      fetch: buildOpenAICodexOAuthFetch({ authStorage: storage as any }),
    });
    const model = wrapLanguageModel({ model: openai.responses('gpt-6-luna'), middleware: createCodexMiddleware() });

    const result = await model.doGenerate({ prompt, maxOutputTokens: 1024 });

    expect(result.content).toMatchObject([{ type: 'text', text: 'Run the tests' }]);
    expect(result.usage).toMatchObject({ inputTokens: { total: 5 }, outputTokens: { total: 3 } });
  });

  it('fail when the stream reports a failed response, instead of returning an empty reply', async () => {
    const event = {
      type: 'response.failed',
      response: { id: 'resp_1', error: { code: 'server_error', message: 'x' } },
    };
    const headers = { 'content-type': 'text/event-stream' };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(`data: ${JSON.stringify(event)}\n\n`, { headers })),
    );
    const fetchWithOAuth = buildOpenAICodexOAuthFetch({ authStorage: storage as any });

    await expect(
      fetchWithOAuth('https://api.openai.com/v1/responses', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-6-luna', input: [] }),
      }),
    ).rejects.toThrow(/server_error/);
  });
});

describe('Codex fetch non-JSON bodies', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('streams non-JSON bodies through byte-for-byte', async () => {
    let sent: Uint8Array | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) => {
        sent = new Uint8Array(await request.arrayBuffer());
        return new Response('{}', { status: 200 });
      }),
    );
    const bytes = new Uint8Array([0xff, 0x00, 0xfe, 0x7b]);

    await buildOpenAICodexOAuthFetch({ authStorage: storage as any })('https://api.openai.com/v1/files', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: bytes,
    });

    expect(sent).toEqual(bytes);
  });
});

describe('stripCodexInputItemIds', () => {
  it('drops item_reference entries and function-call ids but keeps call_id', () => {
    const body = JSON.stringify({
      store: false,
      input: [
        { type: 'item_reference', id: 'rs_ref' },
        { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
      ],
    });

    expect(JSON.parse(stripCodexInputItemIds(body)).input).toEqual([
      { type: 'function_call', call_id: 'call_1', name: 'read', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
    ]);
  });

  it('leaves stored requests unchanged', () => {
    const body = JSON.stringify({ store: true, input: [{ type: 'item_reference', id: 'rs_1' }] });

    expect(stripCodexInputItemIds(body)).toBe(body);
  });
});

describe('Codex fetch JSON detection', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('strips ids when content-type has parameters and mixed case', async () => {
    let sent = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) => {
        sent = await request.text();
        return new Response('{}', { status: 200 });
      }),
    );

    await buildOpenAICodexOAuthFetch({ authStorage: storage as any })('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'Application/JSON; charset=utf-8' },
      body: JSON.stringify({ store: false, input: [{ type: 'reasoning', id: 'rs_old', encrypted_content: 'x' }] }),
    });

    expect(sent).not.toContain('rs_old');
  });
});

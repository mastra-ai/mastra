import { afterEach, describe, expect, it, vi } from 'vitest';
import { Agent } from '../../agent/agent';
import { ConsoleLogger } from '../../logger';
import { Mastra } from '../../mastra';

const cloudflare = {
  routerId: 'cloudflare-ai-gateway/anthropic/claude-haiku-4.5',
  model: 'anthropic/claude-haiku-4.5',
  endpoint: 'https://gateway.ai.cloudflare.com/v1/account-123/gateway-123/compat/chat/completions',
  token: 'fake-cloudflare-token',
} as const;
const cohere = {
  routerId: 'cohere/command-a-03-2025',
  model: 'command-a-03-2025',
  endpoint: 'https://api.cohere.ai/compatibility/v1/chat/completions',
  token: 'fake-cohere-key',
} as const;
const urlVars = ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_GATEWAY_ID'] as const;

function setup(routerId: typeof cloudflare.routerId | typeof cohere.routerId, url?: string) {
  vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'account-123');
  vi.stubEnv('CLOUDFLARE_GATEWAY_ID', 'gateway-123');
  vi.stubEnv('CLOUDFLARE_API_TOKEN', cloudflare.token);
  vi.stubEnv('COHERE_API_KEY', cohere.token);
  vi.stubEnv('CLOUDFLARE_AI_GATEWAY_BASE_URL', undefined);
  vi.stubEnv('COHERE_BASE_URL', undefined);
  const logs = vi.spyOn(ConsoleLogger.prototype, 'error').mockImplementation(() => {});
  const agent = new Agent({
    id: 'router-test',
    name: 'router-test',
    instructions: 'Say hello',
    model: url ? { id: routerId, url } : routerId,
  });
  new Mastra({ agents: { agent }, logger: new ConsoleLogger({ level: 'error' }) });
  const requests: { url: string; method: string; auth: string | null; model: string }[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const body = await request.json();
    requests.push({
      url: request.url,
      method: request.method,
      auth: request.headers.get('authorization'),
      model: body.model,
    });
    const base = { id: 'completion-1', created: 1, model: body.model };
    if (!body.stream) {
      return Response.json({
        ...base,
        choices: [{ index: 0, message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' }],
      });
    }
    const part = { ...base, object: 'chat.completion.chunk' };
    const message = {
      ...part,
      choices: [{ index: 0, delta: { role: 'assistant', content: 'Hello' }, finish_reason: null }],
    };
    const end = { ...part, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
    return new Response(`data: ${JSON.stringify(message)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  vi.stubGlobal('fetch', fetch);
  return { agent, logs, requests, fetch };
}

async function expectConfigError(agent: Agent, method: 'generate' | 'stream', message: string) {
  if (method === 'generate') {
    await expect(agent.generate('hello', { maxRetries: 0 })).rejects.toThrow(message);
    return;
  }
  const result = await agent.stream('hello', { maxRetries: 0 });
  const errors = [];
  for await (const part of result.fullStream) {
    if (part.type === 'error') errors.push(part.payload.error);
  }
  expect(errors).toHaveLength(1);
  expect(String(errors[0])).toContain(message);
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(['generate', 'stream'] as const)('%s', method => {
  it.each([cloudflare, cohere])('routes $routerId with its bearer key and original model ID', async provider => {
    const { agent, requests } = setup(provider.routerId);
    expect(await (await agent[method]('hello', { maxRetries: 0 })).text).toBe('Hello');
    expect(requests).toEqual([
      { url: provider.endpoint, method: 'POST', auth: `Bearer ${provider.token}`, model: provider.model },
    ]);
  });

  it.each(
    (['CLOUDFLARE_API_TOKEN', 'COHERE_API_KEY', ...urlVars] as const).flatMap(variable =>
      [undefined, '', '   '].map((value, index) => ({ variable, value, index })),
    ),
  )('reports $variable with invalid value $index before fetch', async ({ variable, value, index }) => {
    const { agent, logs, fetch } = setup(variable === 'COHERE_API_KEY' ? cohere.routerId : cloudflare.routerId);
    const token = `diagnostic-token-${method}-${variable}-${index}`;
    vi.stubEnv('CLOUDFLARE_API_TOKEN', token);
    vi.stubEnv(variable, value);
    const message = variable.endsWith('_ID')
      ? `Missing environment variable ${variable} required to build provider URL`
      : `Could not find API key process.env.${variable}`;
    await expectConfigError(agent, method, message);
    expect(fetch).not.toHaveBeenCalled();
    const diagnostics = logs.mock.calls.map(args =>
      args.map(arg => String(arg instanceof Error ? arg : ((arg as { error?: unknown })?.error ?? arg))).join(' '),
    );
    expect(diagnostics.filter(log => log.includes(message))).toHaveLength(1);
    expect(diagnostics.join('\n')).not.toContain(token);
    expect(diagnostics.join('\n')).not.toContain(cohere.token);
  });

  it.each([undefined, 'https://explicit.example.test/v1'])(
    'routes Cohere after its base URL changes (explicit URL: %s)',
    async url => {
      const { agent, requests } = setup(cohere.routerId, url);
      const call = async () => expect(await (await agent[method]('hello', { maxRetries: 0 })).text).toBe('Hello');
      await call();
      vi.stubEnv('COHERE_BASE_URL', 'https://override.example.test/v1');
      await call();
      vi.stubEnv('COHERE_BASE_URL', undefined);
      await call();
      const explicitEndpoint = url && `${url}/chat/completions`;
      expect(requests.map(request => request.url)).toEqual([
        explicitEndpoint ?? cohere.endpoint,
        explicitEndpoint ?? 'https://override.example.test/v1/chat/completions',
        explicitEndpoint ?? cohere.endpoint,
      ]);
    },
  );

  it('revalidates the Cloudflare URL after warming the cache', async () => {
    const { agent, requests, fetch } = setup(cloudflare.routerId);
    const call = async () => expect(await (await agent[method]('hello', { maxRetries: 0 })).text).toBe('Hello');
    await call();
    for (const variable of urlVars) {
      const previous = process.env[variable];
      vi.stubEnv(variable, undefined);
      await expectConfigError(agent, method, `Missing environment variable ${variable}`);
      expect(fetch).toHaveBeenCalledTimes(1);
      vi.stubEnv(variable, previous);
    }
    vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'new-account');
    await call();
    expect(requests[1]?.url).toBe(cloudflare.endpoint.replace('account-123', 'new-account'));
    vi.stubEnv('CLOUDFLARE_AI_GATEWAY_BASE_URL', 'https://example.test/v1');
    for (const variable of urlVars) vi.stubEnv(variable, undefined);
    await call();
    expect(requests[2]?.url).toBe('https://example.test/v1/chat/completions');
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

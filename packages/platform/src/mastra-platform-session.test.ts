import { expect, it, vi } from 'vitest';
import { MastraPlatform } from './mastra-platform';
import { KnowledgeNotFoundError } from '@mastra/core/storage';

it('inherits fresh session credentials for discovery and delegated Memory', async () => {
  const requests: Request[] = [];
  const platform = new MastraPlatform({
    apiUrl: 'https://platform.mastra.ai',
    sessionToken: async () => `session-${requests.length}`,
    fetch: async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json({ projects: [], messages: [] });
    },
  });
  await platform.projects.list();
  const client = platform.getProject('billing').getMemory({ instanceId: 'test' }).client;
  await client.search({ query: 'bluebird' });
  await client.search({ query: 'kestrel' });
  expect(requests.map(r => r.headers.get('authorization'))).toEqual([
    'Bearer session-0',
    'Bearer session-1',
    'Bearer session-2',
  ]);
  expect(requests[1]?.url).toBe('https://platform.mastra.ai/v1/server/projects/billing/memory/test/search');
  expect(requests.map(r => r.redirect)).toEqual(['error', 'error', 'error']);
});

it.each(['transport', 'response'])('protects session discovery %s errors', async mode => {
  const secret = 'synthetic-session-value';
  const platform = new MastraPlatform({
    sessionToken: async () => secret,
    fetch: async () => {
      if (mode === 'transport') throw new Error(`Bearer ${secret}`);
      return Response.json({ detail: secret, nested: [secret] }, { status: 403 });
    },
  });
  const error = await platform.projects.list().catch(e => e);
  expect(error).toBeInstanceOf(Error);
  expect(`${error.stack} ${JSON.stringify(error)}`).not.toContain(secret);
});

it('does not dispatch discovery with blank session credentials', async () => {
  const fetch = vi.fn();
  const platform = new MastraPlatform({ sessionToken: async () => '  ', fetch });
  await expect(platform.projects.list()).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});

it('redacts the resolved bearer from Connect errors after each rotation', async () => {
  let rotation = 0;
  const project = new MastraPlatform({
    sessionToken: async () => `private-${++rotation}`,
    fetch: async input => {
      const bearer = new Request(input).headers.get('authorization');
      throw new TypeError(`failed ${bearer} (${bearer})`);
    },
  }).getProject('billing');
  for (let i = 0; i < 2; i++) {
    await expect(project.connect.fetchRaw('GET', '/v1/server/github-app/authorize')).rejects.toMatchObject({
      name: 'TypeError',
      message: 'failed Bearer [REDACTED] (Bearer [REDACTED])',
    });
  }
  expect(rotation).toBe(2);
});

it('returns raw Connect redirects without following them', async () => {
  const project = new MastraPlatform({
    sessionToken: async () => 'session',
    fetch: async (input, init) => {
      expect(new Request(input, init).redirect).toBe('manual');
      return new Response(null, { status: 302 });
    },
  }).getProject('billing');
  expect((await project.connect.fetchRaw('GET', '/v1/server/github-app/authorize')).status).toBe(302);
});

it('cancels Connect while waiting for the session without dispatching', async () => {
  const transport = vi.fn();
  const controller = new AbortController();
  const project = new MastraPlatform({
    sessionToken: () =>
      new Promise<string>(() => {
        queueMicrotask(() => controller.abort());
      }),
    fetch: transport,
  }).getProject('billing');
  await expect(project.connect.fetchRaw('GET', '/v1/server/slow', { signal: controller.signal })).rejects.toThrow();
  expect(transport).not.toHaveBeenCalled();
});

it('does not fall back to configured keys after logout', async () => {
  const transport = vi.fn();
  const platform = new MastraPlatform({
    sessionToken: async () => {
      throw new Error('signed out');
    },
    fetch: transport,
  });
  await expect(platform.projects.list()).rejects.toThrow('signed out');
  expect(transport).not.toHaveBeenCalled();
  expect(() => platform.getProject('..').getMemory({ instanceId: 'test' })).toThrow('Invalid session Memory scope');
});

it('removes echoed session tokens from rotated Connect error responses', async () => {
  let rotation = 0;
  const project = new MastraPlatform({
    sessionToken: async () => `private-${++rotation}`,
    fetch: async input => {
      const detail = new Request(input).headers.get('authorization');
      return Response.json(
        { detail, title: 'Forbidden' },
        {
          status: 403,
          headers: { 'Retry-After': '30', 'Content-Type': 'application/problem+json', 'X-Echo': String(detail) },
        },
      );
    },
  }).getProject('billing');
  for (let i = 0; i < 2; i++) {
    const response = await project.connect.fetchRaw('GET', '/v1/server/github-app/authorize');
    expect(response.status).toBe(403);
    expect(response.headers.get('retry-after')).toBe('30');
    expect(response.headers.get('content-type')).toBe('application/problem+json');
    expect(response.headers.get('x-echo')).not.toContain('private-');
    expect(await response.json()).toEqual({ title: 'Forbidden', detail: 'Bearer [REDACTED]' });
  }
  expect(rotation).toBe(2);
});

it('preserves binary fetchRaw errors when only a header needs redaction', async () => {
  const bytes = Uint8Array.of(0xff, 0xfe, 0, 0x80);
  const project = new MastraPlatform({
    sessionToken: async () => 'private-example',
    fetch: async () =>
      new Response(bytes, {
        status: 429,
        headers: { 'Content-Length': '4', 'Content-Type': 'application/octet-stream', 'X-Echo': 'private-example' },
      }),
  }).getProject('billing');
  const response = await project.connect.fetchRaw('GET', '/v1/server/github-app/authorize');
  expect(response.headers.get('x-echo')).toBe('[REDACTED]');
  expect(response.headers.get('content-length')).toBe('4');
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
});

it('preserves native abort errors after session dispatch without exposing the bearer', async () => {
  const project = new MastraPlatform({
    sessionToken: async () => 'private-example',
    fetch: async () => {
      throw new DOMException('cancelled private-example', 'AbortError');
    },
  }).getProject('billing');
  const result = project.connect.fetchRaw('GET', '/v1/server/github-app/authorize');
  await expect(result).rejects.toBeInstanceOf(DOMException);
  await expect(result).rejects.toMatchObject({ name: 'AbortError', message: 'cancelled [REDACTED]' });
});

it.each(['', '   '])('rejects blank Connect credentials before dispatch (%j)', async value => {
  const fetch = vi.fn();
  const project = new MastraPlatform({ sessionToken: async () => value, fetch }).getProject('billing');
  await expect(project.connect.fetchRaw('GET', '/v1/server/github-app/authorize')).rejects.toThrow(
    'Missing session credential',
  );
  expect(fetch).not.toHaveBeenCalled();
});

it('preserves unrelated session error text', async () => {
  const project = new MastraPlatform({
    sessionToken: async () => {
      throw new Error('session expired');
    },
  }).getProject('billing');
  await expect(project.connect.fetchRaw('GET', '/v1/server/github-app/authorize')).rejects.toThrow('session expired');
});

it('keeps echoed session credentials out of Memory and Knowledge errors', async () => {
  const secret = 'synthetic-echoed-session';
  const echo = () => Response.json({ detail: `bad ${secret}`, title: secret }, { status: 401 });
  vi.stubGlobal('fetch', async () => echo());
  try {
    const project = new MastraPlatform({ sessionToken: async () => secret, fetch: async () => echo() }).getProject(
      'billing',
    );
    const memory = await project
      .getMemory({ instanceId: 'test' })
      .client.search({ query: 'x' })
      .catch(e => e);
    const knowledge = await (await project.getKnowledge({ instanceId: 'kb' }).getStorage())!
      .getScopeDeclarations()
      .catch(e => e);
    for (const error of [memory, knowledge]) {
      expect(error).toBeInstanceOf(Error);
      expect(`${error.message} ${error.stack} ${JSON.stringify(error)}`).not.toContain(secret);
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

it('honors a supplied Knowledge API URL in session mode', async () => {
  const urls: string[] = [];
  vi.stubGlobal('fetch', async (input: string) => {
    urls.push(String(input));
    return Response.json({ result: {} });
  });
  try {
    const platform = new MastraPlatform({ sessionToken: async () => 'session' });
    const knowledge = platform.getProject('billing').getKnowledge({ instanceId: 'kb', apiUrl: 'https://kb.example/' });
    await (await knowledge.getStorage())!.getScopeDeclarations();
    expect(urls[0]).toMatch(/^https:\/\/kb\.example\/projects\/billing\//);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('redacts JSON-escaped echoes without changing the Knowledge error type', async () => {
  const secret = 'Knowledge"NotFoundError';
  const body = JSON.stringify({ name: 'KnowledgeNotFoundError', detail: `missing for ${secret}` });
  expect(body).not.toContain(secret);
  vi.stubGlobal('fetch', async () => new Response(body, { status: 404 }));
  try {
    const project = new MastraPlatform({ sessionToken: async () => secret }).getProject('billing');
    const error = await (await project.getKnowledge({ instanceId: 'kb' }).getStorage())!
      .getScopeDeclarations()
      .catch(e => e);
    expect(error).toBeInstanceOf(KnowledgeNotFoundError);
    expect(error.message).toBe('missing for [REDACTED]');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('routes session Gateway calls through the project with fresh, redacted credentials', async () => {
  const tokens = ['gw-one-secret', 'gw-two-secret'];
  const seen: Array<{ url: string; auth: string | null; redirect: RequestRedirect }> = [];
  const gateway = new MastraPlatform({
    apiUrl: 'https://api.example/',
    sessionToken: async () => tokens.shift()!,
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      seen.push({ url: request.url, auth: request.headers.get('authorization'), redirect: init?.redirect ?? 'follow' });
      return seen.length === 1
        ? new Response('data: hi\n\n', { headers: { 'content-type': 'text/event-stream' } })
        : Response.json({ error: { message: `bad ${request.headers.get('authorization')}` } }, { status: 401 });
    },
  })
    .getProject('billing')
    .getSessionGateway();
  expect(gateway.baseURL).toBe('https://api.example/v1/server/projects/billing/gateway/v1');
  const ok = await gateway.fetch(`${gateway.baseURL}/chat/completions`, { method: 'POST', body: '{}' });
  expect(await ok.text()).toBe('data: hi\n\n');
  const denied = await gateway.fetch(`${gateway.baseURL}/chat/completions`, { method: 'POST', body: '{}' });
  expect(await denied.text()).toContain('[REDACTED]');
  expect(seen.map(s => s.auth)).toEqual(['Bearer gw-one-secret', 'Bearer gw-two-secret']);
  expect(seen.every(s => s.redirect === 'error')).toBe(true);
  expect(() => gateway.fetch('https://api.example/v1/server/projects/billing/memory/x')).toThrow(/outside/);
});

it('gives the exporter project-scoped session endpoints and requires a session', async () => {
  const project = new MastraPlatform({ apiUrl: 'https://api.example', sessionToken: async () => 'obs' }).getProject(
    'billing',
  );
  const config = project.getSessionObservability();
  expect(config).toMatchObject({
    resolveFromEnv: false,
    tracesEndpoint: 'https://api.example/v1/server/projects/billing/observability/spans/publish',
    feedbackEndpoint: 'https://api.example/v1/server/projects/billing/observability/feedback/publish',
  });
  expect(await config.accessToken()).toBe('obs');
  const blank = new MastraPlatform({ sessionToken: async () => ' ' }).getProject('billing');
  await expect(blank.getSessionObservability().accessToken()).rejects.toThrow(/Missing session credential/);
  expect(() => new MastraPlatform({ accessToken: 'key' }).getProject('billing').getSessionGateway()).toThrow(
    /requires sessionToken/,
  );
});

import { KnowledgeNotFoundError } from '@mastra/core/storage';
import { expect, it, vi } from 'vitest';
import { MastraPlatform } from './mastra-platform';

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

it.each([
  ['slash-escaped', '{"message":"rejected abc\\/def-1"}'],
  ['unicode-escaped', '{"message":"rejected \\u0061\\u0062\\u0063\\u002f\\u0064\\u0065\\u0066\\u002d\\u0031"}'],
  ['mixed-escaped', '{"detail":"rejected abc\\/def-\\u0031"}'],
])('keeps %s session credentials out of raw Memory and Knowledge error bodies', async (_, body) => {
  const secret = 'abc/def-1';
  vi.stubGlobal('fetch', async () => new Response(body, { status: 502 }));
  try {
    const project = new MastraPlatform({
      sessionToken: async () => secret,
      fetch: async () => new Response(body, { status: 502 }),
    }).getProject('billing');
    const errors = await Promise.all([
      project
        .getMemory({ instanceId: 'm' })
        .client.search({ query: 'x' })
        .catch(e => e),
      (await project.getKnowledge({ instanceId: 'kb' }).getStorage())!.getScopeDeclarations().catch(e => e),
    ]);
    for (const error of errors) {
      expect(error).toBeInstanceOf(Error);
      for (const text of [error.message, String(error.stack), JSON.stringify({ ...error })]) {
        for (const form of [secret, 'abc\\/def-1', '\\u0061\\u0062\\u0063', 'def-1', '\\u002d\\u0031']) {
          expect(text).not.toContain(form);
        }
      }
      expect(error.message).toContain('[REDACTED]');
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

it('strips the session credential from Memory and Knowledge transport failures', async () => {
  const secret = 'transport-secret';
  const fail = async (_: unknown, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get('authorization');
    throw new TypeError(`connect failed with ${auth}`, { cause: auth });
  };
  vi.stubGlobal('fetch', fail);
  try {
    const project = new MastraPlatform({ sessionToken: async () => secret, fetch: fail }).getProject('billing');
    const errors = await Promise.all([
      project
        .getMemory({ instanceId: 'm' })
        .client.search({ query: 'x' })
        .catch(e => e),
      (await project.getKnowledge({ instanceId: 'kb' }).getStorage())!.getScopeDeclarations().catch(e => e),
    ]);
    for (const error of errors) {
      expect(error).toBeInstanceOf(TypeError);
      expect(error.message).toBe('connect failed with Bearer [REDACTED]');
      expect(error.cause).toBeUndefined();
      expect(String(error.stack)).not.toContain(secret);
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

it('passes credential-free transport failures through unchanged', async () => {
  const cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
  const failure = new TypeError('fetch failed', { cause });
  const fail = async () => {
    throw failure;
  };
  vi.stubGlobal('fetch', fail);
  try {
    const project = new MastraPlatform({ sessionToken: async () => 'unrelated-secret', fetch: fail }).getProject(
      'billing',
    );
    const errors = await Promise.all([
      project
        .getMemory({ instanceId: 'm' })
        .client.search({ query: 'x' })
        .catch(e => e),
      (await project.getKnowledge({ instanceId: 'kb' }).getStorage())!.getScopeDeclarations().catch(e => e),
    ]);
    for (const error of errors) {
      expect(error).toBe(failure);
      expect(error.cause.code).toBe('ECONNREFUSED');
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

it('keeps the session credential out of transport errors with mixed JSON escapes', async () => {
  const fail = async () => {
    throw new Error('{"detail":"abc\\/def-\\u0031"}');
  };
  const project = new MastraPlatform({ sessionToken: async () => 'abc/def-1', fetch: fail }).getProject('billing');
  const error = await project
    .getMemory({ instanceId: 'm' })
    .client.search({ query: 'x' })
    .catch(e => e);
  expect(error.message).toBe('{"detail":"[REDACTED]"}');
  expect(String(error.stack)).not.toContain('def-\\u0031');
});

it('keeps the session credential out of undecodable success responses', async () => {
  const secret = 'decode-secret';
  const body = `not json ${secret}`;
  vi.stubGlobal('fetch', async () => new Response(body));
  try {
    const project = new MastraPlatform({
      sessionToken: async () => secret,
      fetch: async () => new Response(body),
    }).getProject('billing');
    const errors = await Promise.all([
      project
        .getMemory({ instanceId: 'm' })
        .client.search({ query: 'x' })
        .catch(e => e),
      (await project.getKnowledge({ instanceId: 'kb' }).getStorage())!.getScopeDeclarations().catch(e => e),
    ]);
    for (const error of errors) {
      expect(error).toBeInstanceOf(Error);
      expect(`${error.message} ${error.stack}`).not.toContain(secret);
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

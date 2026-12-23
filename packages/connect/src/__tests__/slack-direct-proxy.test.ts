import { RequestContext } from '@mastra/core/request-context';
import { describe, expect, it, vi } from 'vitest';

import { MastraConnectError } from '../errors.js';
import { createSlackDirectProxy } from '../runtime/slack-direct-proxy.js';

const TOKEN = 'xoxb-secret-test-token';

function proxyWith(fetchMock: typeof fetch, token = TOKEN) {
  return createSlackDirectProxy({ resolveToken: async () => token, fetch: fetchMock });
}

function okFetch(body: unknown = { ok: true }) {
  return vi.fn<typeof fetch>().mockImplementation(async () => Response.json(body));
}

describe('createSlackDirectProxy', () => {
  describe('endpoint normalization and origin pin', () => {
    it.each([
      ['reactions.add', 'https://slack.com/api/reactions.add'],
      ['/chat.update', 'https://slack.com/api/chat.update'],
      ['/api/users.getPresence', 'https://slack.com/api/users.getPresence'],
      ['usergroups.users.list', 'https://slack.com/api/usergroups.users.list'],
    ])('normalizes %s to %s', async (endpoint, expected) => {
      const fetchMock = okFetch();
      await proxyWith(fetchMock).post({ endpoint });
      expect(fetchMock).toHaveBeenCalledWith(expected, expect.anything());
    });

    it.each([
      ['https://evil.example/steal'],
      ['//evil.example/steal'],
      ['../internal'],
      ['conversations.list?injected=1'],
      ['conversations/list'],
      ['conversations.list#frag'],
      [''],
    ])('rejects endpoint %s instead of leaving the Slack origin', async endpoint => {
      const fetchMock = okFetch();
      await expect(proxyWith(fetchMock).get({ endpoint })).rejects.toThrow(/Invalid Slack API endpoint/);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('rejects baseUrlOverride without sending a request', async () => {
      const fetchMock = okFetch();
      await expect(
        proxyWith(fetchMock).get({ endpoint: 'conversations.list', baseUrlOverride: 'https://evil.example' }),
      ).rejects.toThrow(/baseUrlOverride is not supported/);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('request shaping', () => {
    it('sends the resolved token as a bearer header and maps GET params to the query string', async () => {
      const fetchMock = okFetch({ ok: true, channels: [] });
      const response = await proxyWith(fetchMock).get({
        endpoint: 'conversations.list',
        params: { limit: 200, types: 'public_channel' },
      });

      const [url, init] = fetchMock.mock.calls[0]!;
      const parsed = new URL(String(url));
      expect(parsed.origin).toBe('https://slack.com');
      expect(parsed.pathname).toBe('/api/conversations.list');
      expect(parsed.searchParams.get('limit')).toBe('200');
      expect(parsed.searchParams.get('types')).toBe('public_channel');
      expect((init!.headers as Record<string, string>)['authorization']).toBe(`Bearer ${TOKEN}`);
      expect(init!.body).toBeUndefined();
      expect(response).toMatchObject({ status: 200, data: { ok: true, channels: [] } });
    });

    it('sends POST data as a JSON body with charset and keeps params in the query string', async () => {
      const fetchMock = okFetch();
      await proxyWith(fetchMock).post({
        endpoint: 'chat.postMessage',
        params: { trace: '1' },
        data: { channel: 'C1', text: 'hello' },
      });

      const [url, init] = fetchMock.mock.calls[0]!;
      expect(new URL(String(url)).searchParams.get('trace')).toBe('1');
      expect(init!.method).toBe('POST');
      const headers = init!.headers as Record<string, string>;
      expect(headers['content-type']).toBe('application/json; charset=utf-8');
      expect(JSON.parse(String(init!.body))).toEqual({ channel: 'C1', text: 'hello' });
    });

    it('drops a template-supplied authorization header instead of forwarding it', async () => {
      const fetchMock = okFetch();
      await proxyWith(fetchMock).post({
        endpoint: 'chat.postMessage',
        headers: { authorization: 'Bearer attacker', 'x-extra': 'kept' },
      });
      const headers = fetchMock.mock.calls[0]![1]!.headers as Record<string, string>;
      expect(headers['authorization']).toBe(`Bearer ${TOKEN}`);
      expect(headers['x-extra']).toBe('kept');
    });

    it('resolves the token per call', async () => {
      const resolveToken = vi.fn(async () => TOKEN);
      const fetchMock = okFetch();
      const proxy = createSlackDirectProxy({ resolveToken, fetch: fetchMock });
      await proxy.get({ endpoint: 'team.info' });
      await proxy.get({ endpoint: 'team.info' });
      expect(resolveToken).toHaveBeenCalledTimes(2);
    });
  });

  describe('retry semantics', () => {
    it('retries a GET on 5xx up to the retries hint', async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response('upstream', { status: 502 }))
        .mockResolvedValueOnce(Response.json({ ok: true }));
      const response = await proxyWith(fetchMock).get({ endpoint: 'users.list', retries: 3 });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(response.data).toEqual({ ok: true });
    });

    it('does not retry a POST on 5xx even with a retries hint', async () => {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response('upstream', { status: 502 }));
      await expect(proxyWith(fetchMock).post({ endpoint: 'chat.postMessage', retries: 3 })).rejects.toMatchObject({
        code: 'proxy_error',
        status: 502,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('retries a POST on 5xx when an Idempotency-Key header makes the replay safe', async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response('upstream', { status: 503 }))
        .mockResolvedValueOnce(Response.json({ ok: true }));
      const response = await proxyWith(fetchMock).post({
        endpoint: 'chat.postMessage',
        headers: { 'Idempotency-Key': 'abc' },
        retries: 3,
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(response.data).toEqual({ ok: true });
    });

    it('retries a rate-limited POST after honoring Retry-After', async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } }))
        .mockResolvedValueOnce(Response.json({ ok: true }));
      const response = await proxyWith(fetchMock).post({ endpoint: 'chat.postMessage', retries: 3 });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(response.data).toEqual({ ok: true });
    });

    it('gives up on persistent 429s once the attempt budget is spent', async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } }));
      await expect(proxyWith(fetchMock).get({ endpoint: 'users.list', retries: 2 })).rejects.toMatchObject({
        code: 'proxy_error',
        status: 429,
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('does not retry on non-transient provider errors', async () => {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response('nope', { status: 403 }));
      await expect(proxyWith(fetchMock).get({ endpoint: 'users.list', retries: 5 })).rejects.toMatchObject({
        code: 'proxy_error',
        status: 403,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('retries a GET on network errors but surfaces them for a POST', async () => {
      const failing = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('fetch failed'));
      await expect(proxyWith(failing).post({ endpoint: 'chat.postMessage', retries: 3 })).rejects.toThrow(
        'fetch failed',
      );
      expect(failing).toHaveBeenCalledTimes(1);

      const recovering = vi
        .fn<typeof fetch>()
        .mockRejectedValueOnce(new TypeError('fetch failed'))
        .mockResolvedValueOnce(Response.json({ ok: true }));
      const response = await proxyWith(recovering).get({ endpoint: 'users.list', retries: 3 });
      expect(recovering).toHaveBeenCalledTimes(2);
      expect(response.data).toEqual({ ok: true });
    });
  });

  describe('token hygiene', () => {
    it('never includes the token in thrown error messages or details', async () => {
      const cases = [
        () => proxyWith(okFetch()).get({ endpoint: 'https://evil.example' }),
        () => proxyWith(okFetch()).get({ endpoint: 'team.info', baseUrlOverride: 'https://evil.example' }),
        () =>
          proxyWith(vi.fn<typeof fetch>().mockResolvedValue(new Response('denied', { status: 403 }))).get({
            endpoint: 'team.info',
          }),
        () =>
          proxyWith(vi.fn<typeof fetch>().mockRejectedValue(new Error('socket hang up'))).get({
            endpoint: 'team.info',
          }),
        () => proxyWith(okFetch()).getConnection(),
      ];
      for (const run of cases) {
        const error = await run().catch((cause: unknown) => cause);
        expect(error).toBeInstanceOf(Error);
        expect(JSON.stringify({ ...(error as Error), message: (error as Error).message })).not.toContain(TOKEN);
      }
    });
  });

  describe('unsupported operations', () => {
    it.each(['getConnection', 'getConnectionWithCredentials', 'getMetadata', 'updateMetadata'] as const)(
      '%s throws unsupported_operation',
      async operation => {
        const proxy = proxyWith(okFetch());
        const call = operation === 'updateMetadata' ? () => proxy.updateMetadata({}) : () => proxy[operation]();
        await expect(call()).rejects.toMatchObject({ code: 'unsupported_operation' });
      },
    );
  });

  describe('paginate', () => {
    it('walks cursor pages against the pinned origin', async () => {
      const pageOne = { members: ['U1', 'U2'], response_metadata: { next_cursor: 'c2' } };
      const pageTwo = { members: ['U3'], response_metadata: { next_cursor: '' } };
      const fetchMock = vi.fn<typeof fetch>().mockImplementation(async input => {
        const url = new URL(String(input));
        expect(url.origin).toBe('https://slack.com');
        return Response.json(url.searchParams.get('cursor') === 'c2' ? pageTwo : pageOne);
      });

      const pages: string[][] = [];
      for await (const page of proxyWith(fetchMock).paginate<string>({
        endpoint: 'conversations.members',
        paginate: {
          type: 'cursor',
          response_path: 'members',
          cursor_path_in_response_body: 'response_metadata.next_cursor',
          cursor_name_in_request: 'cursor',
        },
      })) {
        pages.push(page);
      }
      expect(pages).toEqual([['U1', 'U2'], ['U3']]);
    });

    it('rejects non-cursor paginate configs', async () => {
      const generator = proxyWith(okFetch()).paginate({
        endpoint: 'files.list',
        paginate: { type: 'offset', offset_name_in_request: 'page' },
      });
      await expect(generator.next()).rejects.toThrow(/only 'cursor'/);
    });
  });

  describe('request context binding', () => {
    it('passes the bound request context to the token resolver', async () => {
      const resolveToken = vi.fn(async () => TOKEN);
      const fetchMock = okFetch();
      const requestContext = new RequestContext();
      const proxy = createSlackDirectProxy({ resolveToken, fetch: fetchMock }).withRequestContext(requestContext);
      await proxy.get({ endpoint: 'team.info' });
      expect(resolveToken).toHaveBeenCalledWith(requestContext);
      expect(proxy.requestContext).toBe(requestContext);
    });
  });

  it('exposes ActionError and zodValidateInput with platform-proxy semantics', async () => {
    const proxy = proxyWith(okFetch());
    const schema = {
      safeParse: (input: unknown) =>
        typeof input === 'string'
          ? ({ success: true, data: input } as const)
          : ({ success: false, error: { message: 'not a string' } } as const),
    };
    await expect(proxy.zodValidateInput({ zodSchema: schema, input: 'ok' })).resolves.toEqual({ data: 'ok' });
    await expect(proxy.zodValidateInput({ zodSchema: schema, input: 42 })).rejects.toBeInstanceOf(proxy.ActionError);
  });

  it('surfaces MastraConnectError with an axios-shaped response.status for template error handlers', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response('missing_scope', { status: 400 }));
    const error = await proxyWith(fetchMock)
      .post({ endpoint: 'chat.postMessage' })
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(MastraConnectError);
    expect((error as MastraConnectError).response?.status).toBe(400);
  });
});

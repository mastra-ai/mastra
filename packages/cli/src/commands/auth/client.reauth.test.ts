import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const credentials = vi.hoisted(() => ({
  login: vi.fn(),
  isInteractive: vi.fn(() => true),
}));

vi.mock('./credentials.js', () => credentials);

const { platformFetch, setCurrentAuth } = await import('./client.js');

const URL_ = 'https://platform.example/v1/server/projects/p1';

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const staleSignIn = { code: 'confirmation_required', detail: 'Sign in again to continue' };

describe('platformFetch when an admin action needs a fresh sign-in', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    credentials.login.mockReset();
    credentials.isInteractive.mockReturnValue(true);
    delete process.env.MASTRA_API_TOKEN;
    setCurrentAuth('old-token');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('signs in through the browser once and retries with the new token', async () => {
    fetchMock.mockResolvedValueOnce(json(403, staleSignIn)).mockResolvedValueOnce(json(200, { ok: true }));
    credentials.login.mockResolvedValue({ token: 'new-token' });

    const response = await platformFetch(URL_, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"name":"x"}',
    });

    expect(response.status).toBe(200);
    expect(credentials.login).toHaveBeenCalledTimes(1);
    const [, retryInit] = fetchMock.mock.calls[1]! as [string, RequestInit];
    expect(new Headers(retryInit.headers).get('authorization')).toBe('Bearer new-token');
    expect(retryInit.body).toBe('{"name":"x"}');
  });

  it('leaves other 403s alone', async () => {
    fetchMock.mockResolvedValueOnce(json(403, { code: 'forbidden' }));

    const response = await platformFetch(URL_);

    expect(response.status).toBe(403);
    expect(credentials.login).not.toHaveBeenCalled();
  });

  it('returns the platform 403 without a browser sign-in when the terminal is not interactive', async () => {
    credentials.isInteractive.mockReturnValue(false);
    fetchMock.mockResolvedValueOnce(json(403, staleSignIn));

    const response = await platformFetch(URL_);

    expect(response.status).toBe(403);
    expect(credentials.login).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns the platform 403 when the person cancels the browser sign-in', async () => {
    fetchMock.mockResolvedValueOnce(json(403, staleSignIn));
    credentials.login.mockRejectedValue(new Error('cancelled'));

    const response = await platformFetch(URL_);

    expect(response.status).toBe(403);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('never opens a browser sign-in for a MASTRA_API_TOKEN', async () => {
    process.env.MASTRA_API_TOKEN = 'env-token';
    setCurrentAuth('env-token');
    fetchMock.mockResolvedValueOnce(json(403, staleSignIn));

    const response = await platformFetch(URL_, {
      headers: { authorization: 'Bearer env-token' },
    });

    expect(response.status).toBe(403);
    expect(credentials.login).not.toHaveBeenCalled();
  });

  it('shares one browser sign-in between concurrent refused requests', async () => {
    fetchMock.mockImplementation(async (_input: string, init?: RequestInit) =>
      new Headers(init?.headers).get('authorization') === 'Bearer new-token'
        ? json(200, { ok: true })
        : json(403, staleSignIn),
    );
    credentials.login.mockResolvedValue({ token: 'new-token' });

    const [first, second] = await Promise.all([platformFetch(URL_), platformFetch(URL_)]);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(credentials.login).toHaveBeenCalledTimes(1);
  });
});

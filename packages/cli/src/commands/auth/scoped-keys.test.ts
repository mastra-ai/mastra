import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('./client.js', () => ({
  MASTRA_PLATFORM_API_URL: 'https://platform.test',
  platformFetch: vi.fn(),
  authHeaders: (token: string, orgId?: string) => ({
    Authorization: `Bearer ${token}`,
    ...(orgId ? { 'x-organization-id': orgId } : {}),
  }),
}));

const { scopedApiKeysEnabled } = await import('./scoped-keys');
const { platformFetch } = await import('./client.js');
const platformFetchMock = vi.mocked(platformFetch);

function flags(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('scopedApiKeysEnabled', () => {
  beforeEach(() => vi.clearAllMocks());

  test('asks the platform for the signed-in user and org', async () => {
    platformFetchMock.mockResolvedValueOnce(flags({ flags: { 'scoped-api-keys': true } }));
    await expect(scopedApiKeysEnabled('tok', 'org_1')).resolves.toBe(true);
    expect(platformFetchMock).toHaveBeenCalledWith('https://platform.test/v1/feature-flags', {
      headers: { Authorization: 'Bearer tok', 'x-organization-id': 'org_1' },
    });
  });

  test('reads as off when the flag is off or missing', async () => {
    platformFetchMock.mockResolvedValueOnce(flags({ flags: { 'scoped-api-keys': false } }));
    await expect(scopedApiKeysEnabled('tok', 'org_1')).resolves.toBe(false);
    platformFetchMock.mockResolvedValueOnce(flags({ flags: {} }));
    await expect(scopedApiKeysEnabled('tok', 'org_1')).resolves.toBe(false);
  });

  test('reads as off when the platform errors or is unreachable', async () => {
    platformFetchMock.mockResolvedValueOnce(flags({ error: 'unavailable' }, 503));
    await expect(scopedApiKeysEnabled('tok', 'org_1')).resolves.toBe(false);
    platformFetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(scopedApiKeysEnabled('tok', 'org_1')).resolves.toBe(false);
  });
});

import { afterEach, expect, it, vi } from 'vitest';
import '../mastra-platform';
import { createServiceCredential, discoverLogin, revokeServiceCredential } from './index';

const apiUrl = 'http://localhost:4400';
const scope = { apiUrl, organizationId: 'o', projectId: 'p' };
const options = { ...scope, name: 'Test host', permissions: ['memory:write', 'observability:write'] } as const;
const token = { id: 'key', projects: ['p'], permissions: options.permissions };
afterEach(() => vi.unstubAllGlobals());

it('only auto-selects unique ready resources within the selected organization and project', async () => {
  const mock = vi.fn(async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer login');
    if (url.endsWith('/orgs')) return Response.json({ organizations: [{ id: 'o' }] });
    expect(headers.get('x-organization-id')).toBe('o');
    if (url.endsWith('/projects')) return Response.json({ projects: [{ id: 'p', organizationId: 'o' }] });
    const ids = url.endsWith('/memory') ? ['a', 'b'] : ['k'];
    return Response.json({
      instances: [
        ...ids.map(id => ({ id, projectId: 'p', status: 'ready' })),
        { id: 'pending', projectId: 'p', status: 'provisioning' },
        { id: 'other', projectId: 'other', status: 'ready' },
      ],
    });
  });
  vi.stubGlobal('fetch', mock);
  expect(await discoverLogin('login', { apiUrl })).toMatchObject({
    stage: 'instances',
    memoryInstances: [{ id: 'a' }, { id: 'b' }],
    knowledgeInstance: { id: 'k' },
  });
  expect(await discoverLogin('login', { apiUrl, memoryInstanceId: 'b' })).toMatchObject({
    stage: 'ready',
    memoryInstance: { id: 'b' },
  });
  await expect(discoverLogin('login', { apiUrl, memoryInstanceId: 'other' })).rejects.toThrow('not available');
});

it('stops at ambiguous organizations and projects without minting a credential', async () => {
  const organizations = [{ id: 'o' }, { id: 'another' }];
  const projects = ['p', 'q'].map(id => ({ id, organizationId: 'o' }));
  const mock = vi.fn(async (url: string) => Response.json(url.endsWith('/orgs') ? { organizations } : { projects }));
  vi.stubGlobal('fetch', mock);
  expect(await discoverLogin('login', { apiUrl })).toEqual({ stage: 'organization', organizations });
  expect(await discoverLogin('login', { apiUrl, organizationId: 'o' })).toMatchObject({ stage: 'project', projects });
  expect(mock).toHaveBeenCalledTimes(3);
});

it('uses login for issuance and revocation, and only the service credential for hosted memory', async () => {
  const mock = vi.fn(async (url: string | URL, init: RequestInit) => {
    const headers = new Headers(init.headers);
    if (String(url).endsWith('/threads/t')) {
      expect(headers.get('authorization')).toBe('Bearer service');
      return Response.json({ id: 't' });
    }
    expect(headers.get('authorization')).toBe('Bearer login');
    expect(headers.get('x-organization-id')).toBe('o');
    if (init.method === 'DELETE') {
      expect(url).toBe(`${apiUrl}/v1/auth/tokens/key`);
      return new Response(null, { status: 204 });
    }
    expect(url).toBe(`${apiUrl}/v1/auth/tokens`);
    expect(JSON.parse(String(init.body))).toEqual({
      name: options.name,
      permissions: options.permissions,
      projects: ['p'],
    });
    return Response.json({ token, secret: 'service' });
  });
  vi.stubGlobal('fetch', mock);
  const { project, keyId } = await createServiceCredential('login', options);
  expect(await project.getMemory({ instanceId: 'm', apiUrl }).client.getThread('t')).toMatchObject({ id: 't' });
  await revokeServiceCredential('login', { ...scope, keyId });
  expect(mock).toHaveBeenCalledTimes(3);
});

it('revokes a broader grant rather than returning the secret', async () => {
  const mock = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ token: { ...token, projects: '*' }, secret: 'service' }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', mock);
  await expect(createServiceCredential('login', options)).rejects.toThrow('key revoked');
  expect(mock).toHaveBeenLastCalledWith(`${apiUrl}/v1/auth/tokens/key`, expect.objectContaining({ method: 'DELETE' }));
});

it('identifies the key to revoke after cleanup fails without disclosing its secret', async () => {
  const cause = new Error('offline');
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(Response.json({ token: { ...token, projects: '*' }, secret: 'private' }))
      .mockRejectedValueOnce(cause),
  );
  await expect(createServiceCredential('login', options)).rejects.toMatchObject({
    cause,
    message: 'Service scope mismatch; failed to revoke key key. Retry revocation.',
  });
});

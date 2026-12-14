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
  expect(requests[1]?.redirect).toBe('error');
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

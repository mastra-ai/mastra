import { Command } from 'commander';
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('../auth/credentials.js', () => ({ getToken: vi.fn(async () => 'tok') }));
vi.mock('../auth/orgs.js', () => ({ resolveCurrentOrg: vi.fn(async () => ({ orgId: 'org-1', orgName: 'Org' })) }));
vi.mock('./resolve-project.js', () => ({
  resolveProject: vi.fn(async () => ({ id: 'proj-1', name: 'My App', slug: 'my-app', organizationId: 'org-1' })),
}));

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockResolvedValue(
    new Response(
      JSON.stringify({
        environment: {
          id: 'env-1',
          projectId: 'proj-1',
          name: 'Staging',
          slug: 'staging',
          type: 'staging',
          envVars: { STRIPE_SECRET_KEY: 'sk_live_secret' },
          managedEnvVarNames: ['DATABASE_URL'],
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ),
  );
});

it('prints a restored environment as JSON without its variable values', async () => {
  const { registerEnvCommands } = await import('./env.js');
  const program = new Command();
  registerEnvCommands(program);
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});

  await program.parseAsync(['node', 'mastra', 'env', 'restore', 'env-1', '--json']);
  await vi.waitFor(() => expect(info).toHaveBeenCalled());

  const output = String(info.mock.calls[0]![0]);
  expect(output).not.toContain('sk_live_secret');
  expect(JSON.parse(output)).toMatchObject({ id: 'env-1', slug: 'staging', managedEnvVarNames: ['DATABASE_URL'] });
  expect(JSON.parse(output)).not.toHaveProperty('envVars');
});

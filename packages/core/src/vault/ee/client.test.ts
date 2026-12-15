/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import { Vault } from '@internal/auth/vault';
import { expect, it } from 'vitest';
import { RequestContext } from '../../request-context';
import { toolVaultScope } from './client';

it('uses trusted tool deployment scope even when the request names another environment', async () => {
  const vault = new Vault({
    toolScope: { projectId: 'project', environmentId: 'preview' },
    fetch: async () => new Response('ok'),
  });
  for (const environmentId of ['preview', 'production']) {
    await vault.addGrant({
      orgId: 'org',
      owner: { kind: 'agent', id: 'agent' },
      projectId: 'project',
      environmentId,
      label: environmentId,
      hosts: [`${environmentId}.test`],
      credential: { type: 'static', secret: 'test' },
    });
  }
  const context = new RequestContext([
    ['organizationId', 'org'],
    ['environmentId', 'production'],
  ]);
  const scope = toolVaultScope(vault, context, 'agent');
  try {
    expect((await scope.client.fetch('https://preview.test')).status).toBe(200);
    expect((await scope.client.fetch('https://production.test')).status).toBe(403);
  } finally {
    await scope.close();
  }
});

import type { Mastra } from '@mastra/core/mastra';
import type { RequestContext } from '@mastra/core/request-context';
import { z } from 'zod/v4';
import { MASTRA_NORMALIZED_USER_KEY } from '../../constants';
import { HTTPException } from '../../http-exception';
import { createRoute } from './route-builder';

function scope(mastra: Mastra, context: RequestContext) {
  const user = z.object({ id: z.string().min(1) }).safeParse(context.getRaw(MASTRA_NORMALIZED_USER_KEY));
  if (!user.success) throw new HTTPException(401);
  const orgId = context.getRaw('organizationId');
  if (typeof orgId !== 'string' || !orgId.trim()) throw new HTTPException(403);
  const vault = mastra.getVault();
  if (!vault) throw new HTTPException(404);
  return { vault, orgId, owner: { kind: 'user' as const, id: user.data.id } };
}

const metadata = z.object({ id: z.string(), label: z.string(), hosts: z.array(z.string()) });
const common = { requiresAuth: true, tags: ['Vault'], responseType: 'json' as const };

export const VAULT_ROUTES = [
  createRoute({
    ...common,
    method: 'GET',
    path: '/vault/grants',
    summary: 'List your active grants',
    responseSchema: z.object({ grants: z.array(metadata) }),
    handler: async ({ mastra, requestContext }) => {
      const { vault, orgId, owner } = scope(mastra, requestContext);
      const grants = await vault.store.listGrants(owner, orgId);
      return { grants: grants.map(grant => metadata.parse(grant)) };
    },
  }),
  createRoute({
    ...common,
    method: 'POST',
    path: '/vault/grants',
    summary: 'Add a personal bearer token grant',
    bodySchema: z.strictObject({
      label: z.string().trim().min(1).max(128),
      hosts: z.array(z.hostname().toLowerCase()).min(1).max(32),
      token: z
        .string()
        .regex(/^[!-~]+$/)
        .max(16384),
    }),
    responseSchema: metadata,
    handler: async ({ mastra, requestContext, label, hosts, token }) => {
      const { vault, orgId, owner } = scope(mastra, requestContext);
      return metadata.parse(
        await vault.addGrant({
          owner,
          orgId,
          label,
          hosts,
          credential: { type: 'static', secret: token, prefix: 'Bearer ' },
        }),
      );
    },
  }),
  createRoute({
    ...common,
    method: 'DELETE',
    path: '/vault/grants/:grantId',
    summary: 'Revoke a personal grant',
    pathParamSchema: z.object({ grantId: z.string().min(1) }),
    responseSchema: z.object({ revoked: z.boolean() }),
    handler: async ({ mastra, requestContext, grantId }) => {
      const { vault, orgId, owner } = scope(mastra, requestContext);
      return { revoked: await vault.revokeGrant(owner, orgId, grantId) };
    },
  }),
] as const;

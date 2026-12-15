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
  return { vault, organizationId: orgId, userId: user.data.id };
}

const metadata = z.object({ id: z.string(), label: z.string(), hosts: z.array(z.string()) });
const common = { requiresAuth: true, tags: ['Vault'], responseType: 'json' as const };

export const VAULT_ROUTES = [
  createRoute({
    ...common,
    method: 'GET',
    path: '/vault/grants',
    summary: 'List your active grants',
    description:
      "Lists the signed-in user's active personal grants in the current organization. The response includes id, label, and hosts, not the stored secret.",
    responseSchema: z.object({ grants: z.array(metadata) }),
    handler: async ({ mastra, requestContext }) => {
      const { vault, ...personal } = scope(mastra, requestContext);
      const grants = await vault.grants.list(personal);
      return { grants: grants.map(grant => metadata.parse(grant)) };
    },
  }),
  createRoute({
    ...common,
    method: 'POST',
    path: '/vault/grants',
    summary: 'Add a personal bearer token grant',
    description: 'Stores a personal bearer token as a static grant for the listed hosts. The token is not returned.',
    bodySchema: z.strictObject({
      label: z.string().trim().min(1).max(128),
      // Keep hostname validation compatible with the Zod bundled in 3.25.
      hosts: z
        .array(
          z
            .string()
            .regex(
              /^(?=.{1,253}\.?$)[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[-0-9a-zA-Z]{0,61}[0-9a-zA-Z])?)*\.?$/,
            )
            .toLowerCase(),
        )
        .min(1)
        .max(32),
      token: z
        .string()
        .regex(/^[!-~]+$/)
        .max(16384),
    }),
    responseSchema: metadata,
    handler: async ({ mastra, requestContext, label, hosts, token }) => {
      const { vault, ...personal } = scope(mastra, requestContext);
      return metadata.parse(
        await vault.grants.create({
          ...personal,
          credential: { label, hosts, credential: { type: 'static', secret: token, prefix: 'Bearer ' } },
        }),
      );
    },
  }),
  createRoute({
    ...common,
    method: 'DELETE',
    path: '/vault/grants/:grantId',
    summary: 'Revoke a personal grant',
    description:
      "Removes one of the signed-in user's personal grants from Mastra. This does not revoke the original token at the provider.",
    pathParamSchema: z.object({ grantId: z.string().min(1) }),
    responseSchema: z.object({ revoked: z.boolean() }),
    handler: async ({ mastra, requestContext, grantId }) => {
      const { vault, ...personal } = scope(mastra, requestContext);
      return { revoked: await vault.grants.revoke({ ...personal, grantId }) };
    },
  }),
] as const;

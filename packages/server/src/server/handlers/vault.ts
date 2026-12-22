import type { Mastra } from '@mastra/core/mastra';
import { MASTRA_NORMALIZED_USER_KEY } from '../constants';
import { HTTPException } from '../http-exception';
import type { StatusCode } from '../http-exception';
import { submitVaultRequestBodySchema, submitVaultRequestResponseSchema } from '../schemas/vault';
import { createRoute } from '../server-adapter/routes/route-builder';

const ERROR_STATUS: Record<string, StatusCode> = {
  not_found: 404,
  invalid: 400,
  expired: 410,
  already_used: 409,
  forbidden: 403,
};

export const SUBMIT_VAULT_REQUEST_ROUTE = createRoute({
  method: 'POST',
  path: '/vault/requests/submit',
  responseType: 'json' as const,
  bodySchema: submitVaultRequestBodySchema,
  responseSchema: submitVaultRequestResponseSchema,
  summary: 'Submit a credential',
  description:
    'Stores the values in Vault as a grant for the agent that asked. The ticket comes from the suspended tool call, works only for the user it was made for, and can be used once.',
  tags: ['Vault'],
  requiresAuth: true,
  // Whoever can run the agent must be able to answer it; the ticket limits this to the user it asked.
  requiresPermission: 'agents:execute',
  handler: async ({ mastra, requestContext, ticket, values, hosts }) => {
    // Only the user set by server auth counts; request bodies can't supply this key.
    const user = requestContext.get(MASTRA_NORMALIZED_USER_KEY) as { id?: unknown } | undefined;
    if (typeof user?.id !== 'string' || !user.id)
      throw new HTTPException(401, { message: 'Sign in to answer a credential request' });
    // Older @mastra/core versions have no getVault() or no credential requests.
    const requests = (mastra as Partial<Pick<Mastra, 'getVault'>>).getVault?.()?.requests;
    if (!requests) throw new HTTPException(404, { message: 'Credential request not found' });
    try {
      const grant = await requests.submit({ ticket, requestContext, values, hosts });
      return { grantId: grant.id, hosts: grant.hosts };
    } catch (error) {
      if (error instanceof Error && error.name === 'VaultRequestError') {
        const status = ERROR_STATUS[(error as Error & { code: string }).code] ?? 400;
        throw new HTTPException(status, { message: error.message });
      }
      throw error;
    }
  },
});

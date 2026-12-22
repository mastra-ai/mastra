import type { Mastra } from '@mastra/core/mastra';
import type { RequestContext } from '@mastra/core/request-context';
import type { VaultCredentialRequest, VaultRequests } from '@mastra/core/vault/ee';
import { MASTRA_NORMALIZED_USER_KEY } from '../constants';
import { HTTPException } from '../http-exception';
import type { StatusCode } from '../http-exception';
import { submitVaultRequestBodySchema, vaultRequestIdPathParams, vaultRequestResponseSchema } from '../schemas/vault';
import { createRoute } from '../server-adapter/routes/route-builder';

const ERROR_STATUS: Record<string, StatusCode> = {
  not_found: 404,
  invalid: 400,
  expired: 410,
  already_used: 409,
  quota: 429,
  forbidden: 403,
};

/** Only the user set by server auth counts; request bodies can't supply this key. */
function requireUserId(requestContext: RequestContext): string {
  const user = requestContext.get(MASTRA_NORMALIZED_USER_KEY) as { id?: unknown } | undefined;
  if (typeof user?.id !== 'string' || !user.id) {
    throw new HTTPException(401, { message: 'Sign in to answer a credential request' });
  }
  return user.id;
}

function requireRequests(mastra: Mastra): VaultRequests {
  // Older @mastra/core versions have no getVault() or no credential requests.
  const requests = (mastra as Partial<Pick<Mastra, 'getVault'>>).getVault?.()?.requests;
  if (!requests) throw new HTTPException(404, { message: 'Credential request not found' });
  return requests;
}

async function run(action: () => Promise<VaultCredentialRequest | null>) {
  let request: VaultCredentialRequest | null;
  try {
    request = await action();
  } catch (error) {
    if (error instanceof Error && error.name === 'VaultRequestError') {
      const status = ERROR_STATUS[(error as Error & { code: string }).code] ?? 400;
      throw new HTTPException(status, { message: error.message });
    }
    throw error;
  }
  if (!request) throw new HTTPException(404, { message: 'Credential request not found' });
  const { orgId: _orgId, userId: _userId, runId: _runId, toolCallId: _toolCallId, ...visible } = request;
  return visible;
}

export const GET_VAULT_REQUEST_ROUTE = createRoute({
  method: 'GET',
  path: '/vault/requests/:requestId',
  responseType: 'json' as const,
  pathParamSchema: vaultRequestIdPathParams,
  responseSchema: vaultRequestResponseSchema,
  summary: 'Get a credential request',
  description: 'Returns a credential request addressed to the signed-in user. Never includes submitted values.',
  tags: ['Vault'],
  requiresAuth: true,
  handler: async ({ mastra, requestContext, requestId }) => {
    const userId = requireUserId(requestContext);
    const requests = requireRequests(mastra);
    return run(() => requests.get({ id: requestId, userId }));
  },
});

export const SUBMIT_VAULT_REQUEST_ROUTE = createRoute({
  method: 'POST',
  path: '/vault/requests/:requestId/submit',
  responseType: 'json' as const,
  pathParamSchema: vaultRequestIdPathParams,
  bodySchema: submitVaultRequestBodySchema,
  responseSchema: vaultRequestResponseSchema,
  summary: 'Submit a credential',
  description: 'Stores the values in Vault as a grant for the requesting agent. A request can be submitted once.',
  tags: ['Vault'],
  requiresAuth: true,
  handler: async ({ mastra, requestContext, requestId, values, hosts }) => {
    const userId = requireUserId(requestContext);
    const requests = requireRequests(mastra);
    return run(() => requests.submit({ id: requestId, userId, values, hosts }));
  },
});

export const DECLINE_VAULT_REQUEST_ROUTE = createRoute({
  method: 'POST',
  path: '/vault/requests/:requestId/decline',
  responseType: 'json' as const,
  pathParamSchema: vaultRequestIdPathParams,
  responseSchema: vaultRequestResponseSchema,
  summary: 'Decline a credential request',
  description: 'Closes the request without storing a credential.',
  tags: ['Vault'],
  requiresAuth: true,
  // The path would derive vault:execute; answering a request needs one permission either way.
  requiresPermission: 'vault:write',
  handler: async ({ mastra, requestContext, requestId }) => {
    const userId = requireUserId(requestContext);
    const requests = requireRequests(mastra);
    return run(() => requests.decline({ id: requestId, userId }));
  },
});

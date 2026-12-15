/** @license Mastra Enterprise License - see ee/LICENSE */
import type { ConnectionProvider, ConnectionRef } from '@internal/auth/vault';
import { WorkOS } from '@workos-inc/node';
import { WorkOSPipesConnectionError } from './vault-pipes';

const hosts = { github: 'api.github.com', attio: 'api.attio.com' };

export class WorkOSPipesProvider implements ConnectionProvider {
  readonly id: string;
  readonly #workos: WorkOS;
  readonly #orgId: string;
  readonly #integration: keyof typeof hosts;

  constructor({ orgId, integration, workos }: { orgId: string; integration: keyof typeof hosts; workos?: WorkOS }) {
    if (!orgId.trim()) throw new Error('Pipes requires an organization');
    this.#orgId = orgId;
    this.#integration = integration;
    this.#workos = workos ?? new WorkOS(process.env.WORKOS_API_KEY, { clientId: process.env.WORKOS_CLIENT_ID });
    this.id = `workos-pipes:${encodeURIComponent(orgId)}:${integration}`;
  }

  async getConnection({ connectionId, userId }: { connectionId: string; userId?: string }): Promise<ConnectionRef> {
    if (!userId || !connectionId) throw new Error('Pipes requires a user and connected account');
    const account = await this.#workos.pipes.getUserConnectedAccount({
      userId,
      organizationId: this.#orgId,
      slug: this.#integration,
      connectedAccountId: connectionId,
      supportsMultipleConnections: true,
    });
    if (
      account.id !== connectionId ||
      account.userId !== userId ||
      account.state !== 'connected' ||
      (account.organizationId != null && account.organizationId !== this.#orgId)
    )
      throw new Error('Pipes account unavailable');
    return { providerId: this.id, connectionId, integrationId: this.#integration };
  }

  get orgId() {
    return this.#orgId;
  }

  allowedHosts({ integrationId }: { integrationId: string }) {
    return integrationId === this.#integration ? [hosts[this.#integration]] : [];
  }

  async authorize({ connection, session, request }: Parameters<ConnectionProvider['authorize']>[0]) {
    const userId = session.user?.id;
    if (
      !userId ||
      session.orgId !== this.#orgId ||
      connection.providerId !== this.id ||
      connection.integrationId !== this.#integration ||
      request.url.origin !== `https://${hosts[this.#integration]}`
    )
      throw new Error('Pipes target not authorized');
    await this.getConnection({ connectionId: connection.connectionId, userId });
    const result = await this.#workos.pipes.getAccessToken({
      provider: this.#integration,
      userId,
      organizationId: this.#orgId,
      connectionOwner: 'user',
      supportsMultipleConnections: true,
      connectedAccountId: connection.connectionId,
    });
    if (!result.active) throw new WorkOSPipesConnectionError(this.#integration, result.error);
    return { headers: { authorization: `Bearer ${result.accessToken.accessToken}` } };
  }
}

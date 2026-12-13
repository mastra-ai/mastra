/** @license Mastra Enterprise License - see ee/LICENSE */
import type { ConnectionProvider, ConnectionRef } from '@mastra/core/vault/ee';
import { getCredential, listProjectConnections, resolveClient } from './client.js';
import type { ConnectClientOptions } from './client.js';

type Options = Omit<ConnectClientOptions, 'resourceId'> & { projectId: string; orgId: string };

/** Install only in the trusted Vault broker. */
export class MastraConnectProvider implements ConnectionProvider {
  readonly id: string;
  readonly #options: Options;

  constructor(options: Options) {
    if (!options.projectId.trim() || !options.orgId.trim())
      throw new Error('Connect requires a project and organization');
    this.#options = { ...options };
    this.id = `mastra-connect:${encodeURIComponent(options.orgId)}:${encodeURIComponent(options.projectId)}`;
  }

  async #lookup({ connectionId, userId }: { connectionId: string; userId?: string }) {
    const client = resolveClient({ ...this.#options, resourceId: userId });
    const accounts = await listProjectConnections(client, this.#options.projectId);
    const account = accounts.find(row => row.id === connectionId);
    if (!account || account.status !== 'active' || (account.resourceId != null && account.resourceId !== userId)) {
      throw new Error('Connect account unavailable');
    }
    return { client, account };
  }

  async getConnection(input: { connectionId: string; userId?: string }): Promise<ConnectionRef> {
    const { account } = await this.#lookup(input);
    return { providerId: this.id, connectionId: account.id, integrationId: account.integrationId };
  }

  get orgId() {
    return this.#options.orgId;
  }

  allowedHosts({ integrationId }: { integrationId: string }) {
    const github = integrationId === 'github';
    return github ? ['github.com', 'api.github.com'] : integrationId === 'attio' ? ['api.attio.com'] : [];
  }

  async authorize({ connection, session, request }: Parameters<ConnectionProvider['authorize']>[0]) {
    const { url } = request;
    const allowed = this.allowedHosts(connection);
    if (
      session.orgId !== this.#options.orgId ||
      connection.providerId !== this.id ||
      url.protocol !== 'https:' ||
      !allowed.includes(url.host)
    ) {
      throw new Error('Connect target not authorized');
    }
    const { client, account } = await this.#lookup({ connectionId: connection.connectionId, userId: session.user?.id });
    if (account.integrationId !== connection.integrationId) throw new Error('Connect integration mismatch');
    const credential = await getCredential(client, account.id);
    if (credential.type === 'two_step') throw new Error('Unsupported Connect credential');
    const token = credential.type === 'oauth2' ? credential.accessToken : credential.apiKey;
    const authorization = url.host === 'github.com' ? `Basic ${btoa(`x-access-token:${token}`)}` : `Bearer ${token}`;
    return { headers: { authorization } };
  }
}

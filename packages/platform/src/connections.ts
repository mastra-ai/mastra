import { z } from 'zod';
import { MastraPlatformError } from './provisioning';
import type { PlatformApi } from './provisioning';

/** A provider an account can be connected for. */
export interface PlatformConnectProvider {
  id: string;
  displayName: string | null;
  authType: string | null;
}

/**
 * An account connected for one owner: the signed-in user, or one of the project's managed agents.
 * Credentials never leave the Platform; this is the connection's metadata only.
 */
export interface PlatformOwnedConnection {
  id: string;
  integrationId: string;
  displayName: string | null;
  /** `active`, `pending`, `needs_reauth`, `error`, or a status a newer Platform adds. */
  status: string;
  accountLabel: string | null;
}

/** A connection being made: open `launchUrl` in a browser signed in to the Platform as the same user. */
export interface PlatformConnectLaunch {
  connectionId: string;
  integrationId: string;
  /** Absolute launch link on the Platform API. It checks the caller's identity before OAuth starts. */
  launchUrl: string;
  expiresAt: string;
}

const providersSchema = z.object({
  providers: z.array(
    z.object({ id: z.string(), displayName: z.string().nullish(), authType: z.string().nullish() }).passthrough(),
  ),
});
const connectionSchema = z
  .object({
    id: z.string(),
    integrationId: z.string(),
    displayName: z.string().nullish(),
    status: z.string(),
    accountLabel: z.string().nullish(),
    scope: z.enum(['global', 'user']).or(z.string()),
  })
  .passthrough();
const connectionsSchema = z.object({ connections: z.array(connectionSchema) });
const statusSchema = z.object({ id: z.string(), status: z.string(), scope: z.string() }).passthrough();
const sessionSchema = z
  .object({
    connectionId: z.string(),
    integrationId: z.string(),
    launchUrl: z.string(),
    expiresAt: z.string(),
  })
  .passthrough();
const idSchema = z.string().trim().min(1, 'An id is required').max(256);

const toOwned = (connection: z.infer<typeof connectionSchema>): PlatformOwnedConnection => ({
  id: connection.id,
  integrationId: connection.integrationId,
  displayName: connection.displayName ?? null,
  status: connection.status,
  accountLabel: connection.accountLabel ?? null,
});

/**
 * Accounts connected for the signed-in Platform user (`project.getUserConnections()`) or for one of
 * the project's managed agents (`project.getAgentConnections(agentId)`), through the managed-agents
 * Connect routes. The Platform decides the owner from the caller's signed-in identity, plus the
 * agent for agent-owned accounts: a project token has no user, so it can't act as either and these
 * calls fail with status 400. An agent's accounts belong to the agent, not to the user who connected
 * them: any project member who can manage the agent sees and manages them.
 *
 * Project-wide connections, which every user of the project shares, are on `project.connect`.
 */
export class PlatformOwnedConnections {
  readonly #api: PlatformApi;
  readonly #apiUrl: string;
  readonly #projectId: string;
  /** The managed agent whose accounts these are; undefined for the signed-in user's own. */
  readonly agentId: string | undefined;

  constructor(options: { api: PlatformApi; apiUrl: string; projectId: string; agentId?: string }) {
    this.#api = options.api;
    this.#apiUrl = options.apiUrl.replace(/\/+$/, '');
    this.#projectId = options.projectId;
    this.agentId = options.agentId === undefined ? undefined : idSchema.parse(options.agentId);
  }

  /** Who owns these accounts: `me` or `agent`. */
  get owner(): 'me' | 'agent' {
    return this.agentId === undefined ? 'me' : 'agent';
  }

  get #mount() {
    return `/v1/server/projects/${encodeURIComponent(this.#projectId)}`;
  }

  async #call<T>(method: string, path: string, signal?: AbortSignal): Promise<T> {
    const query = this.agentId === undefined ? '' : `?agent=${encodeURIComponent(this.agentId)}`;
    try {
      return await this.#api.request<T>(method, `${this.#mount}/connect${path}${query}`, undefined, { signal });
    } catch (error) {
      // Managed agents answers 400 when the caller has no user to own the account.
      if (error instanceof MastraPlatformError && error.status === 400 && /resource-id/i.test(error.message)) {
        throw new MastraPlatformError(
          `Connecting accounts for ${this.agentId === undefined ? 'yourself' : `agent ${this.agentId}`} needs a signed-in Platform user; a project token can't act as one.`,
          400,
          error.body,
          { cause: error },
        );
      }
      throw error;
    }
  }

  /** The providers accounts can be connected for, as the project allows them. */
  async listProviders(options: { signal?: AbortSignal } = {}): Promise<PlatformConnectProvider[]> {
    const { providers } = providersSchema.parse(await this.#call('GET', '/providers', options.signal));
    return providers.map(provider => ({
      id: provider.id,
      displayName: provider.displayName ?? null,
      authType: provider.authType ?? null,
    }));
  }

  /** This owner's own accounts. Project-wide connections, which the Platform lists too, are left out. */
  async listConnections(options: { signal?: AbortSignal } = {}): Promise<PlatformOwnedConnection[]> {
    const { connections } = connectionsSchema.parse(await this.#call('GET', '/connections', options.signal));
    return connections.filter(connection => connection.scope === 'user').map(toOwned);
  }

  /** One account's status, as the Platform knows it now. Poll it after opening a launch link. */
  async getStatus(
    connectionId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ id: string; status: string }> {
    const id = idSchema.parse(connectionId);
    const result = statusSchema.parse(
      await this.#call('GET', `/connections/${encodeURIComponent(id)}/status`, options.signal),
    );
    return { id: result.id, status: result.status };
  }

  /**
   * Starts connecting an account for `provider`. Nothing is connected until the user opens the
   * returned `launchUrl` and finishes the provider's consent; the connection stays `pending` until then.
   */
  async connect(provider: string, options: { signal?: AbortSignal } = {}): Promise<PlatformConnectLaunch> {
    const id = idSchema.parse(provider);
    const session = sessionSchema.parse(
      await this.#call('POST', `/${encodeURIComponent(id)}/sessions`, options.signal),
    );
    return {
      connectionId: session.connectionId,
      integrationId: session.integrationId,
      launchUrl: this.#launchUrl(session.launchUrl, session.connectionId),
      expiresAt: session.expiresAt,
    };
  }

  /**
   * Starts connecting a new account for the provider of an existing one, to replace an account that
   * needs reauthorizing. The old connection stays until you disconnect it.
   */
  async reconnect(connectionId: string, options: { signal?: AbortSignal } = {}): Promise<PlatformConnectLaunch> {
    const id = idSchema.parse(connectionId);
    const existing = (await this.listConnections(options)).find(connection => connection.id === id);
    if (!existing) throw new MastraPlatformError(`Connection ${id} not found`, 404, undefined);
    return this.connect(existing.integrationId, options);
  }

  /** Disconnects one of this owner's accounts. The Platform refuses project-wide connections here. */
  async disconnect(connectionId: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    const id = idSchema.parse(connectionId);
    await this.#call('DELETE', `/connections/${encodeURIComponent(id)}`, options.signal);
  }

  /**
   * The launch link the Platform returned, made absolute on the API it came from. Only a launch path
   * under this project's connect routes is accepted, and an agent's link always names the agent.
   */
  #launchUrl(raw: string, connectionId: string): string {
    // Under the API URL's own path, if it has one (e.g. behind a proxy at https://host/platform).
    const base = new URL(`${this.#apiUrl}${this.#mount}/`);
    const url = raw.startsWith('/connect/') ? new URL(raw.slice(1), base) : new URL(raw, base);
    const expected = `${base.pathname}connect/connections/${encodeURIComponent(connectionId)}/launch`;
    if (url.origin !== base.origin || url.pathname !== expected || url.username || url.password) {
      throw new MastraPlatformError('The Platform returned an unexpected launch link', undefined, undefined);
    }
    if (this.agentId !== undefined && url.searchParams.get('agent') !== this.agentId) {
      url.searchParams.set('agent', this.agentId);
    }
    return url.href;
  }
}

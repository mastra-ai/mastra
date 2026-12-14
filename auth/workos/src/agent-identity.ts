/**
 * WorkOS agent identity provider for Mastra.
 *
 * Maps each Mastra agent to a WorkOS agent blueprint and uses WorkOS Agent Auth
 * to mint short-lived agent tokens and verify inbound ones.
 *
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import { AgentIdentity } from '@internal/auth/identity';
import type {
  AgentIdentityRecord,
  AgentToken,
  AgentTokenRequest,
  AgentTokenVerifyOptions,
  VerifiedAgent,
} from '@internal/auth/identity';
import { WorkOS } from '@workos-inc/node';
import type { AgentBlueprint, MintAgentTokenOptions } from '@workos-inc/node';

const PROVIDER = 'workos';
/** Re-mint cached tokens this long before they expire. */
const TOKEN_REFRESH_MARGIN_MS = 60_000;

export interface WorkOSAgentIdentityOptions {
  /** Existing WorkOS client to reuse. When set, apiKey/clientId are ignored. */
  workos?: WorkOS;
  /** WorkOS API key (defaults to WORKOS_API_KEY env var) */
  apiKey?: string;
  /** WorkOS Client ID (defaults to WORKOS_CLIENT_ID env var) */
  clientId?: string;
  /** Default organization for autonomous tokens when the request has none. */
  organizationId?: string;
  /**
   * Existing blueprint ids keyed by Mastra agent id. Agents not listed get a
   * blueprint named `mastra:<agentId>`, created on first use.
   */
  blueprints?: Record<string, string>;
  /** Permission ceiling for blueprints created by Mastra. */
  permissions?: string[];
  /** Session settings for blueprints created by Mastra. */
  sessionSettings?: {
    maxAgeSeconds: number;
    accessTokenTtlSeconds: number;
    refreshTokenTtlSeconds: number;
  };
  /** Also ask WorkOS whether verified tokens were revoked (one API call per verify). */
  checkForRevoked?: boolean;
}

/**
 * @example
 * ```typescript
 * import { Mastra } from '@mastra/core';
 * import { WorkOSAgentIdentity } from '@mastra/auth-workos';
 *
 * const mastra = new Mastra({
 *   agents: { support },
 *   identity: new WorkOSAgentIdentity({ organizationId: 'org_123' }),
 * });
 *
 * const { token } = await mastra.getIdentity()!.getToken({ agentId: 'support' });
 * ```
 */
export class WorkOSAgentIdentity extends AgentIdentity {
  readonly provider = PROVIDER;
  private workos: WorkOS;
  private options: WorkOSAgentIdentityOptions;
  private blueprintIds = new Map<string, string>();
  private tokenCache = new Map<string, AgentToken>();

  constructor(options: WorkOSAgentIdentityOptions = {}) {
    super({ name: 'WorkOSAgentIdentity' });
    this.workos = options.workos ?? createClient(options);
    this.options = options;
    for (const [agentId, blueprintId] of Object.entries(options.blueprints ?? {})) {
      this.blueprintIds.set(agentId, blueprintId);
    }
  }

  async register(agent: { id: string; name?: string; description?: string }): Promise<AgentIdentityRecord> {
    const existing = await this.getIdentity(agent.id);
    if (existing) return existing;

    const blueprint = await this.workos.agents.createBlueprint({
      name: blueprintName(agent.id),
      description: agent.description ?? agent.name,
      permissions: this.options.permissions,
      sessionSettings: this.options.sessionSettings ?? {
        maxAgeSeconds: 86_400,
        accessTokenTtlSeconds: 900,
        refreshTokenTtlSeconds: 86_400,
      },
    });
    this.blueprintIds.set(agent.id, blueprint.id);
    return toRecord(agent.id, blueprint);
  }

  async getIdentity(agentId: string): Promise<AgentIdentityRecord | null> {
    const knownId = this.blueprintIds.get(agentId);
    if (knownId) {
      return toRecord(agentId, await this.workos.agents.getBlueprint(knownId));
    }
    const blueprints = await (await this.workos.agents.listBlueprints()).autoPagination();
    const blueprint = blueprints.find(b => b.name === blueprintName(agentId));
    if (!blueprint) return null;
    this.blueprintIds.set(agentId, blueprint.id);
    return toRecord(agentId, blueprint);
  }

  async getToken(request: AgentTokenRequest): Promise<AgentToken> {
    // Reject constraints WorkOS cannot honor before consulting the autonomous cache.
    this.assertRequestHonored(request);
    // Delegated tokens depend on the caller's subject token, so only autonomous tokens are cached.
    const cacheKey = request.subjectToken
      ? undefined
      : `${request.agentId}|${request.organizationId ?? this.options.organizationId ?? ''}`;
    const cached = cacheKey ? this.tokenCache.get(cacheKey) : undefined;
    if (cached && cached.expiresAt.getTime() - Date.now() > TOKEN_REFRESH_MARGIN_MS) return cached;

    const token = await this.mintToken(request);
    if (cacheKey) this.tokenCache.set(cacheKey, token);
    return token;
  }

  /**
   * WorkOS mint options have no audience, scope list, or on-behalf-of field.
   * `subjectToken` is a user access token (`user_delegated`) only — not an agent token.
   */
  private assertRequestHonored(request: AgentTokenRequest): void {
    if (request.audience !== undefined) {
      throw new Error(
        '[WorkOSAgentIdentity] Cannot honor `audience`. WorkOS issues agent tokens for the configured client ID, and this provider will not return an audience it did not receive from WorkOS.',
      );
    }
    if (request.scopes !== undefined) {
      throw new Error(
        '[WorkOSAgentIdentity] Cannot honor `scopes`. WorkOS agent token minting does not accept a scope list; permissions come from the agent blueprint.',
      );
    }
    if (request.onBehalfOf) {
      throw new Error(
        `[WorkOSAgentIdentity] Cannot honor \`onBehalfOf\` for agent '${request.agentId}'. ` +
          "Pass the delegating user's access token as `subjectToken`. " +
          'This provider mints user-delegated tokens only and will not fall back to an autonomous token when delegation was requested.',
      );
    }
  }

  private async mintToken(request: AgentTokenRequest): Promise<AgentToken> {
    const { subject: agentBlueprintId } = await this.register({ id: request.agentId });

    let mint: MintAgentTokenOptions;
    if (request.subjectToken) {
      mint = { type: 'user_delegated', agentBlueprintId, userAccessToken: request.subjectToken };
    } else {
      const organizationId = request.organizationId ?? this.options.organizationId;
      if (!organizationId) {
        throw new Error(
          `[WorkOSAgentIdentity] Cannot mint an autonomous token for agent '${request.agentId}' without an organizationId. ` +
            'Pass organizationId in the request or the constructor, or pass subjectToken for a user-delegated token.',
        );
      }
      mint = { type: 'autonomous', agentBlueprintId, organizationId };
    }

    const minted = await this.workos.agents.mintToken(mint);
    return {
      token: minted.accessToken,
      tokenType: 'Bearer',
      expiresAt: new Date(Date.now() + minted.expiresIn * 1000),
      scopes: minted.permissions,
    };
  }

  async verifyToken(token: string, options: AgentTokenVerifyOptions = {}): Promise<VerifiedAgent | null> {
    const result = await this.workos.agents.validateCredential({
      type: 'access_token',
      credential: token,
      audience: options.audience,
      checkForRevoked: this.options.checkForRevoked,
    });
    if (!result.valid || !result.claims) return null;

    // The SDK drops `permissions` and `agent_blueprint_id`; the signature is already verified, so read them raw.
    const raw = decodePayload(token);
    const { claims } = result;
    const scopes = Array.isArray(raw.permissions)
      ? raw.permissions.filter((p): p is string => typeof p === 'string')
      : (claims.scope?.split(' ').filter(Boolean) ?? []);
    if (options.requiredScopes?.some(scope => !scopes.includes(scope))) return null;

    const blueprintId = typeof raw.agent_blueprint_id === 'string' ? raw.agent_blueprint_id : undefined;
    return {
      subject: claims.registrationId,
      provider: PROVIDER,
      agentId: blueprintId ? this.agentIdFor(blueprintId) : undefined,
      scopes,
      actingFor: claims.actor ? { id: claims.actor.sub } : undefined,
      expiresAt: new Date(claims.expiresAt * 1000),
      claims: raw,
    };
  }

  /** Mastra agent id for a blueprint this instance knows about. */
  private agentIdFor(blueprintId: string): string | undefined {
    for (const [agentId, id] of this.blueprintIds) if (id === blueprintId) return agentId;
    return undefined;
  }

  /** Revokes every active session minted from the agent's blueprint. The blueprint itself is kept. */
  async revoke(agentId: string): Promise<void> {
    for (const key of this.tokenCache.keys()) if (key.startsWith(`${agentId}|`)) this.tokenCache.delete(key);
    const identity = await this.getIdentity(agentId);
    if (!identity) return;
    const sessions = await (
      await this.workos.agents.listInstanceSessions({ agentBlueprintId: identity.subject })
    ).autoPagination();
    await Promise.all(
      sessions.filter(s => s.status === 'active').map(s => this.workos.agents.revokeInstanceSession(s.id)),
    );
  }
}

function createClient(options: WorkOSAgentIdentityOptions) {
  const apiKey = options.apiKey ?? process.env.WORKOS_API_KEY;
  const clientId = options.clientId ?? process.env.WORKOS_CLIENT_ID;
  if (!apiKey || !clientId) {
    throw new Error(
      'WorkOS API key and client ID are required. ' +
        'Provide them in the options or set WORKOS_API_KEY and WORKOS_CLIENT_ID environment variables.',
    );
  }
  return new WorkOS(apiKey, { clientId });
}

function decodePayload(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8'));
}

function blueprintName(agentId: string) {
  return `mastra:${agentId}`;
}

function toRecord(agentId: string, blueprint: AgentBlueprint): AgentIdentityRecord {
  return {
    agentId,
    subject: blueprint.id,
    provider: PROVIDER,
    metadata: { blueprintName: blueprint.name, permissions: blueprint.permissions },
  };
}

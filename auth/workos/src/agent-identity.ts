/**
 * WorkOS agent identity provider for Mastra.
 *
 * Maps each Mastra agent to a WorkOS agent blueprint and uses WorkOS Agent Auth
 * to mint short-lived agent tokens and verify inbound ones.
 *
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import { assertAgentIdentityLicensed } from '@internal/auth/ee';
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
  /** Default organization for autonomous tokens and required organization for incoming tokens. */
  organizationId?: string;
  /**
   * Existing blueprint ids keyed by Mastra agent id.
   * A deployment with more than one process must pass these ids. First use in one process
   * creates a blueprint named `mastra:<agentId>`. A successful create in one process isn't
   * merged with a successful create in another. WorkOS returns 409 when the name is already in
   * use. This process then looks up that blueprint and uses it when the lookup finds it. If the
   * lookup doesn't find it, the call throws the 409 error.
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
  /** In-flight registrations, so two first uses in this process create one blueprint. */
  private registrations = new Map<string, Promise<AgentIdentityRecord>>();
  /** Set while `revoke` is running so a token request waits instead of creating a session mid-scan. */
  private revokeGates = new Map<string, Promise<void>>();
  /** Token requests that have passed the revoke gate and not yet finished. */
  private inflightMints = new Map<string, Set<Promise<void>>>();
  /** Bumped when revoke starts, so an in-flight request cannot refill the cache revoke just cleared. */
  private mintGeneration = new Map<string, number>();

  constructor(options: WorkOSAgentIdentityOptions = {}) {
    super({ name: 'WorkOSAgentIdentity' });
    this.workos = options.workos ?? createClient(options);
    this.options = options;
    for (const [agentId, blueprintId] of Object.entries(options.blueprints ?? {})) {
      this.blueprintIds.set(agentId, blueprintId);
    }
  }

  async register(agent: { id: string; name?: string; description?: string }): Promise<AgentIdentityRecord> {
    const inflight = this.registrations.get(agent.id);
    if (inflight) return inflight;
    const pending = this.createRegistration(agent).finally(() => {
      if (this.registrations.get(agent.id) === pending) this.registrations.delete(agent.id);
    });
    this.registrations.set(agent.id, pending);
    return pending;
  }

  /**
   * Same process: concurrent first use shares one create.
   * Across processes: pass `blueprints` with an id created ahead of time. WorkOS returns 409 when
   * the name is already in use. This process then looks up that blueprint and uses it when the lookup
   * finds it. If the lookup doesn't find it, the call throws the 409 error. A successful create in one
   * process isn't merged with a successful create in another, so a replicated deployment that omits
   * `blueprints` can register more than one blueprint.
   */
  private async createRegistration(agent: {
    id: string;
    name?: string;
    description?: string;
  }): Promise<AgentIdentityRecord> {
    const existing = await this.getIdentity({ agentId: agent.id });
    if (existing) return existing;

    try {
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
    } catch (error) {
      if (!isBlueprintConflict(error)) throw error;
      // The winner may not be listed on the first read after a 409.
      for (let attempt = 0; attempt < 3; attempt++) {
        const raced = await this.getIdentity({ agentId: agent.id });
        if (raced) return raced;
      }
      throw error;
    }
  }

  async getIdentity({ agentId }: { agentId: string }): Promise<AgentIdentityRecord | null> {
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

    for (;;) {
      // A license rejected after startup must deny issuance, including a cache hit.
      assertAgentIdentityLicensed();
      await this.waitForRevoke(request.agentId);
      assertAgentIdentityLicensed();

      // Delegated tokens depend on the caller's subject token, so only autonomous tokens are cached.
      const cacheKey = request.subjectToken
        ? undefined
        : `${request.agentId}|${request.organizationId ?? this.options.organizationId ?? ''}`;
      const cached = cacheKey ? this.tokenCache.get(cacheKey) : undefined;
      if (
        cached &&
        cached.expiresAt.getTime() - Date.now() > TOKEN_REFRESH_MARGIN_MS &&
        !this.revokeGates.has(request.agentId)
      ) {
        return cached;
      }

      const generation = this.mintGeneration.get(request.agentId) ?? 0;
      const finish = this.trackMint(request.agentId);
      // A revoke that started after the wait must not be missed. Drop out of the in-flight set
      // before waiting again, or revoke and this request deadlock.
      if (this.revokeGates.has(request.agentId)) {
        finish();
        continue;
      }
      try {
        const token = await this.mintToken(request);
        // A rejection during the WorkOS call must not cache or return the token.
        // The call itself isn't cancelled. That session remains active until it expires or revoke runs.
        assertAgentIdentityLicensed();
        const revokeStarted =
          (this.mintGeneration.get(request.agentId) ?? 0) !== generation || this.revokeGates.has(request.agentId);
        if (cacheKey && !revokeStarted) {
          this.tokenCache.set(cacheKey, token);
        }
        return token;
      } finally {
        finish();
      }
    }
  }

  /**
   * WorkOS mint options have no audience, scope list, or on-behalf-of field.
   * `subjectToken` is a user access token (`user_delegated`) only — not an agent token.
   */
  private assertRequestHonored(request: AgentTokenRequest): void {
    if (request.subjectToken !== undefined && request.subjectToken.length === 0) {
      throw new Error(
        `[WorkOSAgentIdentity] subjectToken is empty for agent '${request.agentId}'. ` +
          'Pass the user access token, or omit subjectToken for an autonomous token. ' +
          'An empty subjectToken does not fall back to the autonomous cache.',
      );
    }
    if (request.subjectToken && request.organizationId !== undefined) {
      throw new Error(
        `[WorkOSAgentIdentity] organizationId is not sent on a user-delegated request for agent '${request.agentId}'. ` +
          'WorkOS reads the organization from the user access token. Omit organizationId, or omit subjectToken for an autonomous token.',
      );
    }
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
    const registered = await this.register({ id: request.agentId });
    const agentBlueprintId = registered.blueprintId ?? registered.subject;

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

  async verifyToken(options: AgentTokenVerifyOptions): Promise<VerifiedAgent | null> {
    assertAgentIdentityLicensed();
    if (!options.audience?.trim()) return null;
    const { token } = options;
    const result = await this.workos.agents.validateCredential({
      type: 'access_token',
      credential: token,
      audience: options.audience,
      checkForRevoked: this.options.checkForRevoked,
    });
    // A rejection during verification must not accept the token.
    assertAgentIdentityLicensed();
    if (!result.valid || !result.claims) return null;
    if (this.options.organizationId !== undefined && result.claims.organizationId !== this.options.organizationId)
      return null;

    // The SDK drops `permissions` and `agent_blueprint_id`; the signature is already verified, so read them raw.
    const raw = decodePayload(token);
    const { claims } = result;
    const scopes = Array.isArray(raw.permissions)
      ? raw.permissions.filter((p): p is string => typeof p === 'string')
      : (claims.scope?.split(' ').filter(Boolean) ?? []);
    if (options.requiredScopes?.some(scope => !scopes.includes(scope))) return null;

    // WorkOS signs user and agent tokens with the same key. The SDK accepts any token that has
    // iss, aud, sub, jti, org_id, exp, and iat, and a Connect user token can carry those claims.
    // `agent_blueprint_id` only maps the token to a blueprint. It does not authenticate a user token.
    const blueprintId =
      typeof raw.agent_blueprint_id === 'string' && raw.agent_blueprint_id.length > 0
        ? raw.agent_blueprint_id
        : undefined;
    if (raw.sub_profile !== 'ai_agent') return null;
    return {
      subject: claims.registrationId,
      organizationId: claims.organizationId,
      blueprintId,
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

  /**
   * Drops this process's cached token and waits for issuance already in flight here. Both are process-local.
   * The session scan lists active sessions for the shared blueprint, so it can end a session another
   * replica created. It misses a session created after the scan. A request that arrives during revoke
   * waits until that scan's revocation responses finish. WorkOS checks JWTs locally, so an already issued
   * token stays acceptable until it expires unless verification sets `checkForRevoked`.
   */
  async revoke({ agentId }: { agentId: string }): Promise<void> {
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const previous = this.revokeGates.get(agentId) ?? Promise.resolve();
    this.revokeGates.set(agentId, gate);
    this.mintGeneration.set(agentId, (this.mintGeneration.get(agentId) ?? 0) + 1);
    this.dropCache(agentId);
    try {
      await previous;
      const pending = [...(this.inflightMints.get(agentId) ?? [])];
      await Promise.allSettled(pending);
      await this.revokeActiveSessions(agentId);
    } finally {
      release();
      if (this.revokeGates.get(agentId) === gate) this.revokeGates.delete(agentId);
    }
  }

  /** Wait out every revoke that is active now, then look again in case another one started. */
  private async waitForRevoke(agentId: string): Promise<void> {
    for (;;) {
      const gate = this.revokeGates.get(agentId);
      if (!gate) return;
      await gate;
      assertAgentIdentityLicensed();
    }
  }

  private dropCache(agentId: string) {
    for (const key of this.tokenCache.keys()) if (key.startsWith(`${agentId}|`)) this.tokenCache.delete(key);
  }

  /** Register a token request that has passed the revoke gate. Returns a function that marks it finished. */
  private trackMint(agentId: string): () => void {
    let finish!: () => void;
    const done = new Promise<void>(resolve => {
      finish = resolve;
    });
    let inflight = this.inflightMints.get(agentId);
    if (!inflight) {
      inflight = new Set();
      this.inflightMints.set(agentId, inflight);
    }
    inflight.add(done);
    return () => {
      inflight.delete(done);
      if (inflight.size === 0) this.inflightMints.delete(agentId);
      finish();
    };
  }

  private async revokeActiveSessions(agentId: string): Promise<void> {
    const identity = await this.getIdentity({ agentId });
    if (!identity) return;
    const blueprintId = identity.blueprintId ?? identity.subject;
    const sessions = await (
      await this.workos.agents.listInstanceSessions({ agentBlueprintId: blueprintId })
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

function isBlueprintConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { status?: number; statusCode?: number; name?: string; code?: string };
  return (
    candidate.status === 409 ||
    candidate.statusCode === 409 ||
    candidate.name === 'ConflictException' ||
    candidate.code === 'conflict'
  );
}

function toRecord(agentId: string, blueprint: AgentBlueprint): AgentIdentityRecord {
  return {
    agentId,
    subject: blueprint.id,
    blueprintId: blueprint.id,
    provider: PROVIDER,
    metadata: { blueprintName: blueprint.name, permissions: blueprint.permissions },
  };
}

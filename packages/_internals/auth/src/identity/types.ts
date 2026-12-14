/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */

/** The human accountable for an agent (owner/sponsor in provider terms). */
export interface AgentIdentityOwner {
  id: string;
  email?: string;
  name?: string;
}

/** A stable identity for one Mastra agent, as known to an identity provider. */
export interface AgentIdentityRecord {
  /** Mastra agent id this identity belongs to. */
  agentId: string;
  /**
   * Provider's stable id for this registration.
   * WorkOS sets this to the agent blueprint id. It is not the access-token `sub`
   * (that is the registration id). Compare `blueprintId` with `VerifiedAgent.blueprintId`.
   */
  subject: string;
  /**
   * Provider blueprint id, when the provider has one.
   * WorkOS sets this to the same blueprint id as `subject`. Verification puts that id here, not in `subject`.
   */
  blueprintId?: string;
  /** Provider that issued the identity (e.g. 'workos'). */
  provider: string;
  /** OAuth client identifier, e.g. a Client ID Metadata Document URL. */
  clientId?: string;
  email?: string;
  owner?: AgentIdentityOwner;
  metadata?: Record<string, unknown>;
}

export interface AgentTokenRequest {
  agentId: string;
  /** Resource the token is for (`aud`). */
  audience?: string;
  scopes?: string[];
  /** User the agent is acting for. When set, the provider issues a delegated token (`act` claim). */
  onBehalfOf?: AgentIdentityOwner;
  /**
   * Access token of the user delegating to this agent (RFC 8693 subject token).
   * This is a user access token, not another agent's token.
   */
  subjectToken?: string;
  /** Organization/tenant to issue the token in. */
  organizationId?: string;
}

export interface AgentToken {
  token: string;
  tokenType: 'Bearer' | 'DPoP';
  /** Absolute expiry. */
  expiresAt: Date;
  scopes?: string[];
  audience?: string;
}

export interface AgentTokenVerifyOptions {
  audience?: string;
  requiredScopes?: string[];
}

/** Result of verifying an inbound agent token. */
export interface VerifiedAgent {
  /** Access-token subject (`sub`). For WorkOS this is the agent registration id, not the blueprint id. */
  subject: string;
  /** Blueprint id carried by the token, when present. Compare this with `AgentIdentityRecord.blueprintId`. */
  blueprintId?: string;
  /** Organization verified by the identity provider. Vault matches this against the request tenant. */
  organizationId?: string;
  provider: string;
  /** Mastra agent id, when the token was issued for a Mastra agent. */
  agentId?: string;
  clientId?: string;
  scopes: string[];
  /** User the agent is acting for, when the token is delegated. */
  actingFor?: AgentIdentityOwner;
  owner?: AgentIdentityOwner;
  expiresAt?: Date;
  claims: Record<string, unknown>;
}

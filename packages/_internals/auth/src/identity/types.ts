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
  /** Stable subject the provider uses for the agent (`sub` claim). */
  subject: string;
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
  /** Access token of the user or agent delegating to this agent (RFC 8693 subject token). */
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
  subject: string;
  /** Organization verified by the identity provider. */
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

/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import { assertAgentIdentityLicensed } from '../ee/license';
import type { MastraAuthProviderOptions } from '../provider';
import { MastraAuthProvider } from '../provider';
import type { MastraAuthRequest } from '../types';
import type { AgentIdentity } from './agent-identity';
import type { VerifiedAgent } from './types';

/** The authenticated caller when another agent calls this server with an agent token. */
export interface AgentCaller extends VerifiedAgent {
  id: string;
  kind: 'agent';
}

export interface AgentIdentityAuthOptions extends MastraAuthProviderOptions<AgentCaller> {
  /** Identity provider that verifies inbound agent tokens. */
  identity: AgentIdentity;
  /** Audience inbound tokens must be issued for. */
  audience: string;
  /** Scopes every inbound agent token must carry. */
  requiredScopes?: string[];
}

/**
 * Server auth provider that accepts agent tokens issued by an {@link AgentIdentity}.
 * Combine with a user auth provider through `CompositeAuth` to accept both.
 *
 * @example
 * ```typescript
 * const identity = new WorkOSAgentIdentity({ organizationId: 'org_123' });
 * new Mastra({
 *   identity,
 *   server: { auth: new CompositeAuth([userAuth, new AgentIdentityAuth({ identity, audience: 'client_123' })]) },
 * });
 * ```
 */
export class AgentIdentityAuth extends MastraAuthProvider<AgentCaller> {
  private identity: AgentIdentity;
  private audience: string;
  private requiredScopes?: string[];
  /** Callers this provider authenticated. CompositeAuth asks every provider, so only these may pass. */
  private readonly callers = new WeakSet<AgentCaller>();

  constructor(options: AgentIdentityAuthOptions) {
    assertAgentIdentityLicensed();
    super({ name: 'AgentIdentityAuth', ...options });
    this.identity = options.identity;
    if (!options.audience?.trim()) throw new Error('AgentIdentityAuth requires an audience');
    this.audience = options.audience;
    this.requiredScopes = options.requiredScopes;
  }

  async authenticateToken(token: string, _request: MastraAuthRequest): Promise<AgentCaller | null> {
    if (!token) return null;
    let verified: VerifiedAgent | null;
    try {
      // A license rejected after startup denies inbound agent auth, including tokens issued earlier.
      assertAgentIdentityLicensed();
      verified = await this.identity.verifyToken({
        token,
        audience: this.audience,
        requiredScopes: this.requiredScopes,
      });
      // A rejection that lands while verification is in flight must not accept the caller.
      assertAgentIdentityLicensed();
    } catch {
      return null;
    }
    if (!verified) return null;
    const caller: AgentCaller = { ...verified, id: verified.subject, kind: 'agent' };
    this.callers.add(caller);
    return caller;
  }

  authorizeUser(user: unknown): boolean {
    return typeof user === 'object' && user !== null && this.callers.has(user as AgentCaller);
  }
}
